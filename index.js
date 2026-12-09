const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const express = require('express');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 3000;
// Middleware must come before routes that use req.body
app.use(express.static('public'));
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.set('view engine', 'ejs');

// PostgreSQL connection pool
const isLocal = ['localhost', '127.0.0.1'].includes(process.env.PSQL_HOST);

const pool = new Pool({
  user: process.env.PSQL_USER,
  host: process.env.PSQL_HOST,
  database: process.env.PSQL_DATABASE,
  password: process.env.PSQL_PASSWORD,
  port: process.env.PSQL_PORT,
  ssl: (isLocal || process.env.PSQL_SSL === 'false') ? false : { rejectUnauthorized: false }
});

// Store's local time zone. Every database connection uses it, so NOW(),
// ::date and EXTRACT(HOUR ...) in the reports follow Chicago time
// instead of the database server's UTC clock.
const STORE_TZ = process.env.STORE_TIMEZONE || 'America/Chicago';
pool.on('connect', client => {
  client.query(`SET TIME ZONE '${STORE_TZ.replace(/'/g, "''")}'`)
    .catch(err => console.error('Could not set time zone:', err));
});

app.set('trust proxy', 1); // Render sits behind a proxy
app.use(session({
  store: new PgStore({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 8
  }
}));

// Create the menu table if it does not already exist
pool.query(`
  CREATE TABLE IF NOT EXISTS menu_items (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price NUMERIC(6,2) NOT NULL CHECK (price >= 0)
  )
`).then(() => pool.query(`
  ALTER TABLE menu_items
    ADD COLUMN IF NOT EXISTS is_recommended BOOLEAN NOT NULL DEFAULT FALSE
`)).catch(err => {
  console.error('Could not create menu_items table:', err);
});

// Inventory ingredients (used by the Inventory card and the Restock report)
pool.query(`
  CREATE TABLE IF NOT EXISTS inventory_items (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    quantity NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
    minimum_quantity NUMERIC(10,2) NOT NULL DEFAULT 10 CHECK (minimum_quantity >= 0)
  )
`).then(() => pool.query(`
  ALTER TABLE inventory_items
    ADD COLUMN IF NOT EXISTS quantity NUMERIC(10,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS minimum_quantity NUMERIC(10,2) NOT NULL DEFAULT 10
`)).catch(err => {
  console.error('Could not create inventory_items table:', err);
});

// Employees (used by the Employees card)
pool.query(`
  CREATE TABLE IF NOT EXISTS staff_members (
    id SERIAL PRIMARY KEY,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    role TEXT NOT NULL
  )
`).catch(err => {
  console.error('Could not create staff_members table:', err);
});

pool.query(`
  CREATE TABLE IF NOT EXISTS kiosk_customers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL
  )
`).then(() => pool.query(`
  ALTER TABLE kiosk_customers
    ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE,
    ADD COLUMN IF NOT EXISTS email TEXT
`)).catch(err => {
  console.error('Could not create kiosk_customers table:', err);
});

pool.query(`
  CREATE TABLE IF NOT EXISTS kiosk_orders (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES kiosk_customers(id),  -- NULL = guest
    source TEXT DEFAULT 'kiosk',
    subtotal NUMERIC(8,2),
    tax NUMERIC(8,2),
    total NUMERIC(8,2),
    order_time TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS kiosk_order_items (
    id SERIAL PRIMARY KEY,
    order_id INT NOT NULL REFERENCES kiosk_orders(id) ON DELETE CASCADE,
    menu_item_id INT NOT NULL REFERENCES menu_items(id),
    size TEXT,
    sugar TEXT,
    ice TEXT,
    toppings TEXT[] DEFAULT '{}',
    price NUMERIC(8,2),
    is_reward BOOLEAN DEFAULT FALSE
  )
`)).then(() => pool.query(
  "ALTER TABLE kiosk_orders ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open'"
 )).then(() => pool.query(
  "ALTER TABLE kiosk_order_items ADD COLUMN IF NOT EXISTS temperature TEXT"
)).then(() => pool.query(
  "ALTER TABLE kiosk_orders ADD COLUMN IF NOT EXISTS payment_method TEXT"
)).then(() => pool.query(`
  -- One-time fix: order_time used to be a plain TIMESTAMP saved in UTC.
  -- Convert it to TIMESTAMPTZ so it records the real moment of each order.
  DO $$
  BEGIN
    IF (SELECT data_type FROM information_schema.columns
        WHERE table_name = 'kiosk_orders' AND column_name = 'order_time')
       = 'timestamp without time zone' THEN
      ALTER TABLE kiosk_orders
        ALTER COLUMN order_time TYPE TIMESTAMPTZ USING order_time AT TIME ZONE 'UTC',
        ALTER COLUMN order_time SET DEFAULT NOW();
    END IF;
  END $$;
`)).catch(err => console.error('Could not create kiosk order tables:', err));

// close the PostgreSQL pool when stopping the app
process.on('SIGINT', async () => {
  await pool.end();
  console.log('Application successfully shut down');
  process.exit(0);
});

// counts paid vs. redeemed drinks for a customer
async function getRewards(db, customerId) {
  const { rows: [c] } = await db.query(`
    SELECT COUNT(*) FILTER (WHERE NOT COALESCE(i.is_reward, false)) AS paid,
           COUNT(*) FILTER (WHERE COALESCE(i.is_reward, false))     AS redeemed
    FROM kiosk_order_items i
    JOIN kiosk_orders o ON o.id = i.order_id
    WHERE o.customer_id = $1`, [customerId]);

  const paid = Number(c.paid);
  const redeemed = Number(c.redeemed);
  const freeDrinks = Math.max(Math.floor(paid / 10) - redeemed, 0);
  const filled = freeDrinks > 0 ? 10 : paid % 10;
  return { paid, redeemed, freeDrinks, filled };
}

// Topping names the kiosk/cashier send that are called something else in inventory_items
// (lowercase topping name -> lowercase inventory name, with or without the "(unit)" part).
const TOPPING_TO_INVENTORY = {
  'boba': 'tapioca pearls'
};

// Turns menu_items.ingredients into a clean list of ingredient names.
// Works whether the column is a text array, JSON, or a comma-separated string.
function parseIngredients(value) {
  if (value == null) return [];
  let list = value;
  if (typeof list === 'string') {
    const t = list.trim();
    if (t.startsWith('[')) {
      try { list = JSON.parse(t); } catch { list = t.slice(1, -1).split(','); }
    } else if (t.startsWith('{')) {
      list = t.slice(1, -1).split(',');          // Postgres array literal
    } else {
      list = t.split(/[,;\n]/);
    }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list
    .map(x => String(x).trim().replace(/^"+|"+$/g, '').toLowerCase())
    .filter(Boolean))];
}

// Home/other pages

app.get('/', (req, res) => {
  res.render('hub');
});

app.get('/login', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.clearCookie('connect.sid');
  req.session.destroy(() => res.render('login'));
});

app.get('/user', async (req, res) => {
  try {
    const queryRes = await pool.query('SELECT * FROM teammembers;');

    res.render('user', {
      teammembers: queryRes.rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Database error');
  }
});

// Google login

app.use(passport.initialize());

passport.use(new GoogleStrategy({
  clientID: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  callbackURL: process.env.GOOGLE_CALLBACK_URL
}, async (accessToken, refreshToken, profile, done) => {
  try {
    const email = profile.emails?.[0]?.value || null;
    const name = profile.displayName || 'Customer';

    let { rows } = await pool.query(
      'SELECT id, name FROM kiosk_customers WHERE google_id = $1', [profile.id]);

    if (!rows.length) {
      ({ rows } = await pool.query(
        `INSERT INTO kiosk_customers (google_id, email, name)
         VALUES ($1, $2, $3) RETURNING id, name`,
        [profile.id, email, name]));
    }
    done(null, rows[0]);
  } catch (err) {
    done(err);
  }
}));

// Send the customer to Google
app.get('/auth/google',
  passport.authenticate('google', { scope: ['profile', 'email'], session: false }));

// Google sends them back here
app.get('/auth/google/callback',
  passport.authenticate('google', { session: false, failureRedirect: '/login' }),
  (req, res, next) => {
    const customer = { id: req.user.id, name: req.user.name };
    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.customer = customer;
      res.redirect('/welcome');
    });
  });

app.post('/logout', (req, res) =>
  req.session.destroy(() => res.redirect('/login')));

app.get('/kiosk', async (req, res, next) => {
  const customer = req.session.customer || null;
  try {
    const rewards = customer ? await getRewards(pool, customer.id) : { freeDrinks: 0 };
    res.render('kiosk', { customer, freeDrinks: rewards.freeDrinks });
  } catch (e) { next(e); }
});

app.get('/welcome', async (req, res, next) => {
  const customer = req.session.customer;
  if (!customer) return res.redirect('/kiosk');

  try {
    // last 3 orders with their drinks
    const { rows: orders } = await pool.query(`
      SELECT o.id, o.order_time, o.total,
             json_agg(json_build_object('name', m.name, 'size', i.size, 'is_reward', i.is_reward)
                      ORDER BY i.id) AS items
      FROM kiosk_orders o
      JOIN kiosk_order_items i ON i.order_id = o.id
      JOIN menu_items m ON m.id = i.menu_item_id
      WHERE o.customer_id = $1
      GROUP BY o.id
      ORDER BY o.order_time DESC
      LIMIT 3`, [customer.id]);

    // paid drinks vs. free drinks already redeemed
    const { filled, freeDrinks } = await getRewards(pool, customer.id);

    // manager's recommended drink (null if none is set)
    const { rows: recRows } = await pool.query(
      `SELECT id, name, price FROM menu_items WHERE is_recommended = TRUE LIMIT 1`);

    res.render('welcome', { customer, orders, filled, freeDrinks, recommended: recRows[0] || null });
  } catch (e) { next(e); }
});

app.get('/cashier', (req, res) => {
  res.render('cashier');
});

app.get('/kitchen', (req, res) => {
  res.render('kitchen');
});

// -------------------- MANAGER PAGE --------------------

// Everything manager.ejs needs. Report routes override the part they fill in.
async function managerData(overrides = {}) {
  const [{ rows: items }, { rows: ingredients }, { rows: employees }] = await Promise.all([
    pool.query('SELECT * FROM menu_items ORDER BY id'),
    pool.query('SELECT id, name, quantity FROM inventory_items ORDER BY name'),
    pool.query(`SELECT id, first_name AS "firstName", last_name AS "lastName", role
                FROM staff_members ORDER BY id`)
  ]);

  return {
    // Menu / inventory / employees come straight from the database
    items,
    ingredients,
    employees,
    message: null,

    // Sales report
    menuChoices: ['All', ...items.map(item => item.name)],
    salesStart: '',
    salesEnd: '',
    salesItem: 'All',
    salesRows: null,

    // X-report
    xDate: '',
    xReportTotalsLabel: '',
    xReportRows: null,

    // Restock report
    restockRows: null,

    // Product usage report
    usageStart: '',
    usageEnd: '',
    usageRows: null,

    ...overrides
  };
}

// Re-render the dashboard with a message instead of a bare error page
async function managerError(res, err, message) {
  console.error(err);
  try {
    res.status(400).render('manager', await managerData({ message }));
  } catch (e) {
    console.error(e);
    res.status(500).send(message);
  }
}

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const money2 = n => Number(n).toFixed(2);

app.get('/manager', async (req, res) => {
  try {
    res.render('manager', await managerData());
  } catch (err) {
    console.error(err);
    res.status(500).send('Database error');
  }
});

// ---------- Inventory ----------

app.post('/manager/inventory/add', async (req, res) => {
  const name = (req.body.name || '').trim();
  try {
    await pool.query(
      'INSERT INTO inventory_items (name, quantity) VALUES ($1, $2)',
      [name, req.body.quantity]
    );
    res.redirect('/manager');
  } catch (err) {
    managerError(res, err, err.code === '23505'
      ? `"${name}" is already in the inventory.`
      : 'Could not add that ingredient.');
  }
});

app.post('/manager/inventory/update/:id', async (req, res) => {
  try {
    await pool.query(
      'UPDATE inventory_items SET quantity = $1 WHERE id = $2',
      [req.body.quantity, req.params.id]
    );
    res.redirect('/manager');
  } catch (err) {
    managerError(res, err, 'Could not update that ingredient.');
  }
});

// ---------- Employees ----------

app.post('/manager/employees/add', async (req, res) => {
  const { first_name, last_name, role } = req.body;
  try {
    await pool.query(
      'INSERT INTO staff_members (first_name, last_name, role) VALUES ($1, $2, $3)',
      [first_name, last_name, role]
    );
    res.redirect('/manager');
  } catch (err) {
    managerError(res, err, 'Could not add that employee.');
  }
});

app.post('/manager/employees/update/:id', async (req, res) => {
  const { first_name, last_name, role } = req.body;
  try {
    await pool.query(
      `UPDATE staff_members SET first_name = $1, last_name = $2, role = $3
       WHERE id = $4`,
      [first_name, last_name, role, req.params.id]
    );
    res.redirect('/manager');
  } catch (err) {
    managerError(res, err, 'Could not update that employee.');
  }
});

app.post('/manager/employees/remove/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM staff_members WHERE id = $1', [req.params.id]);
    res.redirect('/manager');
  } catch (err) {
    managerError(res, err, 'Could not remove that employee.');
  }
});

// ---------- Reports ----------

// Sales report: quantity + revenue per day per item, with a total row
app.get('/manager/reports/sales', async (req, res) => {
  const salesStart = req.query.start || '';
  const salesEnd = req.query.end || '';
  const salesItem = req.query.item || 'All';

  try {
    if ((salesStart && !isDate(salesStart)) || (salesEnd && !isDate(salesEnd)) ||
        (salesStart && salesEnd && salesStart > salesEnd)) {
      return res.render('manager', await managerData({
        salesStart, salesEnd, salesItem,
        message: 'Sales report: please enter a valid date range (start must not be after end).'
      }));
    }

    const { rows } = await pool.query(
      `SELECT to_char(o.order_time::date, 'YYYY-MM-DD') AS date,
              m.name AS item,
              COUNT(*)::int AS quantity,
              COALESCE(SUM(i.price), 0) AS revenue
       FROM kiosk_order_items i
       JOIN kiosk_orders o ON o.id = i.order_id
       JOIN menu_items m ON m.id = i.menu_item_id
       WHERE ($1::date IS NULL OR o.order_time::date >= $1::date)
         AND ($2::date IS NULL OR o.order_time::date <= $2::date)
         AND ($3 = 'All' OR m.name = $3)
       GROUP BY o.order_time::date, m.id, m.name
       ORDER BY o.order_time::date, m.name`,
      [salesStart || null, salesEnd || null, salesItem]
    );

    const salesRows = rows.map(r => ({ ...r, revenue: Number(r.revenue) }));
    if (salesRows.length) {
      salesRows.push({
        date: 'Total',
        item: salesItem === 'All' ? 'All items' : salesItem,
        quantity: salesRows.reduce((s, r) => s + r.quantity, 0),
        revenue: salesRows.reduce((s, r) => s + r.revenue, 0),
        total: true
      });
    }

    res.render('manager', await managerData({ salesStart, salesEnd, salesItem, salesRows }));
  } catch (err) {
    managerError(res, err, 'Could not run the sales report.');
  }
});

// X-report: hourly orders and sales for one day (read-only)
app.get('/manager/reports/x', async (req, res) => {
  const xDate = req.query.date || '';

  try {
    if (!isDate(xDate)) {
      return res.render('manager', await managerData({
        xDate, message: 'X-Report: please choose a valid date.'
      }));
    }

    const { rows } = await pool.query(
      `SELECT EXTRACT(HOUR FROM order_time)::int AS hr,
              COUNT(*)::int AS orders,
              COALESCE(SUM(subtotal), 0) AS sales,
              COALESCE(SUM(tax), 0) AS tax,
              COALESCE(SUM(total), 0) AS total,
              COALESCE(SUM(total) FILTER (WHERE payment_method = 'Cash'), 0) AS cash,
              COALESCE(SUM(total) FILTER (WHERE payment_method = 'Card'), 0) AS card
       FROM kiosk_orders
       WHERE order_time::date = $1::date
       GROUP BY hr
       ORDER BY hr`,
      [xDate]
    );

    const xReportRows = rows.map(r => ({
      hourLabel: `${r.hr % 12 || 12}:00 ${r.hr < 12 ? 'AM' : 'PM'}`,
      orders: r.orders,
      sales: Number(r.sales),
      peak: false
    }));

    let xReportTotalsLabel = `No orders found for ${xDate}.`;
    if (xReportRows.length) {
      const peak = xReportRows.reduce((a, b) => (b.sales > a.sales ? b : a));
      peak.peak = true;
      const sum = key => rows.reduce((s, r) => s + Number(r[key]), 0);
      xReportTotalsLabel =
        `Totals for ${xDate}: ${sum('orders')} orders | $${money2(sum('sales'))} sales | ` +
        `$${money2(sum('tax'))} tax | $${money2(sum('total'))} total | ` +
        `$${money2(sum('cash'))} cash | $${money2(sum('card'))} card | ` +
        `Peak hour: ${peak.hourLabel}`;
    }

    res.render('manager', await managerData({ xDate, xReportRows, xReportTotalsLabel }));
  } catch (err) {
    managerError(res, err, 'Could not run the X-report.');
  }
});

// Restock report: ingredients below their minimum quantity
app.get('/manager/reports/restock', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT name,
              quantity AS "current",
              minimum_quantity AS "minimum",
              (minimum_quantity - quantity) AS shortfall
       FROM inventory_items
       WHERE quantity < minimum_quantity
       ORDER BY (minimum_quantity - quantity) DESC, name`
    );

    const restockRows = rows.map(r => ({
      name: r.name,
      current: Number(r.current),
      minimum: Number(r.minimum),
      shortfall: Number(r.shortfall)
    }));

    res.render('manager', await managerData({ restockRows }));
  } catch (err) {
    managerError(res, err, 'Could not run the restock report.');
  }
});

// Product usage report: orders per day for each menu item (drawn as a time series)
app.get('/manager/reports/usage', async (req, res) => {
  const usageStart = req.query.start || '';
  const usageEnd = req.query.end || '';

  try {
    if (!isDate(usageStart) || !isDate(usageEnd) || usageStart > usageEnd) {
      return res.render('manager', await managerData({
        usageStart, usageEnd,
        message: 'Product usage: please enter a valid date range (start must not be after end).'
      }));
    }

    const { rows } = await pool.query(
      `SELECT to_char(o.order_time::date, 'YYYY-MM-DD') AS date,
              m.name AS menu_item,
              COUNT(*)::int AS amount_sold
       FROM kiosk_order_items i
       JOIN kiosk_orders o ON o.id = i.order_id
       JOIN menu_items m ON m.id = i.menu_item_id
       WHERE o.order_time::date BETWEEN $1::date AND $2::date
       GROUP BY o.order_time::date, m.id, m.name
       ORDER BY o.order_time::date, m.name`,
      [usageStart, usageEnd]
    );

    res.render('manager', await managerData({ usageStart, usageEnd, usageRows: rows }));
  } catch (err) {
    managerError(res, err, 'Could not run the product usage report.');
  }
});

// Add a menu item
app.post('/manager/add', async (req, res) => {
  const { name, category, price } = req.body;

  try {
    await pool.query(
      `INSERT INTO menu_items (name, category, price)
       VALUES ($1, $2, $3)`,
      [name, category, price]
    );

    res.redirect('/manager');
  } catch (err) {
    console.error(err);
    res.status(500).send('Could not add menu item');
  }
});

// Update a menu item
app.post('/manager/update/:id', async (req, res) => {
  const { name, category, price } = req.body;
  const { id } = req.params;

  try {
    await pool.query(
      `UPDATE menu_items
       SET name = $1, category = $2, price = $3
       WHERE id = $4`,
      [name, category, price, id]
    );

    res.redirect('/manager');
  } catch (err) {
    console.error(err);
    res.status(500).send('Could not update menu item');
  }
});

// Recommended drink
app.post('/manager/recommended', async (req, res) => {
  const id = req.body.id ? Number(req.body.id) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE menu_items SET is_recommended = FALSE');
    if (id) await client.query('UPDATE menu_items SET is_recommended = TRUE WHERE id = $1', [id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
  } finally {
    client.release();
  }
  res.redirect('/manager');
});

// Items with no drink options (no size, temperature, sugar, ice or toppings):
// anything in these categories, plus these items by name.
// Compared without caring about capital letters.
const FOOD_CATEGORIES = ['food'];
const FOOD_NAMES = ['bubble waffle'];
const low = s => String(s || '').trim().toLowerCase();
const isFoodItem = (category, name) =>
  FOOD_CATEGORIES.includes(low(category)) || FOOD_NAMES.includes(low(name));

app.get('/api/menu', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, category, price FROM menu_items ORDER BY id');
    res.json(rows.map(r => ({ ...r, isFood: isFoodItem(r.category, r.name) })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Could not load menu' });
  }
});

app.post('/api/orders', async (req, res) => {
  const { source, items } = req.body;
  // Cashier sends 'Cash' or 'Card'; the kiosk has no cash drawer, so its orders are card
  const payment = ['Cash', 'Card'].includes(req.body.payment) ? req.body.payment
                : (source || 'kiosk') === 'kiosk' ? 'Card' : null;
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'Empty order' });
  }
  const customerId = req.session.customer ? req.session.customer.id : null;
  const round2 = n => Math.round(n * 100) / 100;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the customer row so two orders can't redeem the same reward at once
    let redeemFirst = false;
    if (customerId) {
      await client.query('SELECT id FROM kiosk_customers WHERE id = $1 FOR UPDATE', [customerId]);
      const { freeDrinks } = await getRewards(client, customerId);
      redeemFirst = freeDrinks > 0;
    }

    // First drink is free if a reward is available; the server computes all totals
    const lines = items.map((i, idx) => ({
      ...i,
      isReward: redeemFirst && idx === 0,
      price: redeemFirst && idx === 0 ? 0 : Number(i.price)
    }));
    const subtotal = round2(lines.reduce((s, l) => s + l.price, 0));
    const tax = round2(subtotal * 0.0825);
    const total = round2(subtotal + tax);

    const o = await client.query(
      `INSERT INTO kiosk_orders (customer_id, source, subtotal, tax, total, payment_method)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [customerId, source || 'kiosk', subtotal, tax, total, payment]);
    const orderId = o.rows[0].id;

    // Look up which items are food, so their drink options are never saved
    const { rows: cats } = await client.query(
      'SELECT id, name, category FROM menu_items WHERE id = ANY($1::int[])',
      [[...new Set(lines.map(l => Number(l.id)))]]);
    const foodIds = new Set(cats.filter(c => isFoodItem(c.category, c.name)).map(c => c.id));

    for (const l of lines) {
      const food = foodIds.has(Number(l.id));
      await client.query(
        `INSERT INTO kiosk_order_items
          (order_id, menu_item_id, size, temperature, sugar, ice, toppings, price, is_reward)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        food
          ? [orderId, l.id, null, null, null, null, [], l.price, l.isReward]
          : [orderId, l.id, l.size, l.temperature === 'Hot' ? 'Hot' : 'Cold',
             l.sugar, l.ice, l.toppings, l.price, l.isReward]);
    }

    // Inventory: every drink ordered uses one of each ingredient listed in
    // menu_items.ingredients, and one of each topping added to it. Done in the same transaction as the order, so the
    // stock only drops if the order is saved.
    const { rows: ingRows } = await client.query(
      'SELECT id, ingredients FROM menu_items WHERE id = ANY($1::int[])',
      [[...new Set(lines.map(l => Number(l.id)))]]);
    const ingredientsById = new Map(ingRows.map(r => [r.id, parseIngredients(r.ingredients)]));

    const used = new Map();                       // ingredient name -> amount used
    for (const l of lines) {
      // Drink ingredients, plus one of each topping added to this drink.
      // A topping already in the drink's ingredient list is not counted twice.
      const toppings = Array.isArray(l.toppings) ? l.toppings : [];
      const names = new Set([
        ...(ingredientsById.get(Number(l.id)) || []),
        ...toppings.map(t => String(t).trim().toLowerCase()).filter(Boolean)
          .map(t => TOPPING_TO_INVENTORY[t] || t)
      ]);
      for (const name of names) {
        used.set(name, (used.get(name) || 0) + 1);
      }
    }
    if (used.size) {
      // Match each name to an inventory row. The full name wins ("aloe vera (scoops)"),
      // otherwise the name without a trailing "(...)" unit note is used, so a topping
      // called "Aloe vera" finds the row "Aloe Vera (scoops)".
      const norm = s => String(s).trim().toLowerCase();
      const stripUnit = s => norm(s).replace(/\s*\([^)]*\)\s*$/, '');
      const { rows: invRows } = await client.query('SELECT id, name FROM inventory_items');
      const byFull = new Map(invRows.map(r => [norm(r.name), r.id]));
      const byBase = new Map(invRows.map(r => [stripUnit(r.name), r.id]));

      const usedById = new Map();                 // inventory id -> amount used
      const missing = [];
      for (const [name, n] of used) {
        const id = byFull.get(name) ?? byBase.get(stripUnit(name));
        if (id === undefined) { missing.push(name); continue; }
        usedById.set(id, (usedById.get(id) || 0) + n);
      }

      if (usedById.size) {
        await client.query(
          `UPDATE inventory_items inv
              SET quantity = GREATEST(inv.quantity - u.n, 0)
             FROM unnest($1::int[], $2::int[]) AS u(id, n)
            WHERE inv.id = u.id`,
          [[...usedById.keys()], [...usedById.values()]]);
      }
      if (missing.length) {
        console.warn('Ingredients not found in inventory_items:', missing.join(', '));
      }
    }

    // Re-check so the kiosk knows if another free drink is waiting
    const after = customerId ? await getRewards(client, customerId) : { freeDrinks: 0 };

    await client.query('COMMIT');
    res.json({ orderNumber: orderId, redeemed: redeemFirst, freeDrinks: after.freeDrinks });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.status(500).json({ error: 'Could not place order' });
  } finally {
    client.release();
  }
});

// kitchen display

app.get('/api/kitchen/orders', async(req, res) => {
  try{
    const {rows} = await pool.query(`SELECT o.id, o.source, o.order_time AS created_at, m.name, i.size, i.temperature, i.sugar, i.ice, i.toppings FROM kiosk_orders o JOIN kiosk_order_items i ON i.order_id = o.id JOIN menu_items m ON m.id = i.menu_item_id WHERE o.status ='open' ORDER by o.order_time ASC, o.id ASC, i.id ASC`);
    const byId = new Map();
    for (const r of rows){
      if(!byId.has(r.id)){
        byId.set(r.id, {id: r.id, source: r.source, created_at: r.created_at, items: []});
      }
      byId.get(r.id).items.push({
        name: r.name,
        size: r.size,
        temperature: r.temperature,
        sugar: r.sugar,
        ice: r.ice,
        toppings: r.toppings || []
      });
    }
    res.json([...byId.values()]);
  } catch(e){
    console.error(e);
    res.status(500).json({error: 'Could not load kitchen orders'});
  }
});

app.post('/api/kitchen/orders/:id/complete', async (req, res) => {
  try{
    const {rowCount} = await pool.query("UPDATE kiosk_orders SET status = 'complete' WHERE id = $1", [req.params.id]);
    if(!rowCount){
      return res.status(404).json({error: 'Order not found'});
    }
    res.json({ok: true});
  } catch(e){
    console.error(e);
    res.status(500).json({error: 'Could not complete Order'});
  }
});

app.get('/api/kitchen/inventory', async(req, res) => {
  try{
      const {rows} = await pool.query(
        `SELECT id, name, quantity, minimum_quantity
        FROM inventory_items
        ORDER BY (quantity < minimum_quantity) DESC, name`);

      res.json(rows.map(r => ({
        id: r.id,
        name: r.name, 
        quantity: Number(r.quantity),
        minimum: Number(r.minimum_quantity),
        low: Number(r.quantity) < Number(r.minimum_quantity) 
      })));
  } catch(e){
      console.error(e);
      res.status(500).json({error: "Could not load inventory"}); 
  }
});

//bobabot
app.post('/api/chat', async(req, res) => {
  try{
    const {rows} = await pool.query('SELECT name, price FROM menu_items');
    const menu = rows.map (r => `${r.name} $${r.price}`).join(', ');
    const prompt = 'You are Bobabot, a cute and friendly helper on the BobaWorld kiosk. ' +
    'Answer in 1 to 3 short, simple sentences with no markdown. ' + 
    `Only suggest drinks from this menu ${menu}. ` +
    'Toppings are boba, lychee jelly, pudding, aloe vera, and cheese foam. ';

    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-goog-api-key': process.env.BOT_API},
      body: JSON.stringify({
        system_instruction: { parts: [{ text: prompt}]},
        contents: [{role: 'user', parts: [{text: String(req.body.message).slice(0,500)}] }]

      })
    });
    const data = await r.json();
    res.json({ reply: data.candidates?.[0]?.content?.parts?.[0]?.text || data.error?.message || 'Sorry, please try again!'});

  } catch (err) {
    console.error(err);
    res.json({reply: 'Sorry, I cannot answer right now.'});
  }

});

// Weather API

app.get('/api/weather', async (req, res) => {
  try {
    const city = process.env.WEATHER_CITY || 'College Station';
    const units = process.env.WEATHER_UNITS || 'imperial';
    const apiKey = process.env.OPENWEATHER_API_KEY;

    if (!apiKey) {
      return res.status(500).json({
        error: 'OPENWEATHER_API_KEY is missing from .env'
      });
    }

    const apiUrl =
      `https://api.openweathermap.org/data/2.5/weather` +
      `?q=${encodeURIComponent(city)}` +
      `&appid=${apiKey}` +
      `&units=${units}`;

    const weatherResponse = await fetch(apiUrl);

    if (!weatherResponse.ok) {
      console.error('OpenWeather status:', weatherResponse.status);
      return res.status(weatherResponse.status).json({
        error: 'Unable to retrieve weather.'
      });
    }

    const weather = await weatherResponse.json();

    res.json({
      city: weather.name,
      temperature: Math.round(weather.main.temp),
      feelsLike: Math.round(weather.main.feels_like),
      description: weather.weather?.[0]?.description || 'Unknown',
      icon: weather.weather?.[0]?.icon || null,
      units
    });
  } catch (err) {
    console.error('Weather API error:', err);
    res.status(500).json({ error: 'Unable to retrieve weather.' });
  }
});


// Start server
app.listen(port, () => {
  console.log(`Example app listening at http://localhost:${port}`);
});