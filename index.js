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

app.set('trust proxy', 1); // Render sits behind a proxy
app.use(session({
  store: new PgStore({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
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
`).catch(err => {
  console.error('Could not create menu_items table:', err);
});

pool.query(`
  CREATE TABLE IF NOT EXISTS kiosk_customers (
    id SERIAL PRIMARY KEY,
    phone TEXT UNIQUE,
    name TEXT NOT NULL
  )
`).then(() => pool.query(`
  ALTER TABLE kiosk_customers
    ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE,
    ADD COLUMN IF NOT EXISTS email TEXT,
    ALTER COLUMN phone DROP NOT NULL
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
    order_time TIMESTAMP DEFAULT NOW()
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

// Home/other pages

app.get('/', (req, res) => {
  res.clearCookie('connect.sid');
  req.session.destroy(() => res.render('hub'));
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

app.get('/login', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.clearCookie('connect.sid');
  req.session.destroy(() => res.render('login'));
});

app.post('/logout', (req, res) =>
  req.session.destroy(() => res.redirect('/login')));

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
  req.session.destroy(() => res.redirect('/kiosk')));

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

    res.render('welcome', { customer, orders, filled, freeDrinks });
  } catch (e) { next(e); }
});

app.get('/cashier', (req, res) => {
  res.render('cashier');
});

app.get('/kitchen', (req, res) => {
  res.render('kitchen');
});

// -------------------- MANAGER PAGE --------------------

app.get('/manager', async (req, res) => {
  try {
    const { rows: items } = await pool.query(
      'SELECT * FROM menu_items ORDER BY id'
    );

    // This creates the choices for the sales-report dropdown.
    const menuChoices = [
      'All',
      ...items.map(item => item.name)
    ];

    res.render('manager', {
      // Menu
      items,
      message: null,

      // Inventory — empty until you build inventory table/routes
      ingredients: [],

      // Employees — empty until you build employees table/routes
      employees: [],

      // Sales report defaults
      menuChoices,
      salesStart: '',
      salesEnd: '',
      salesItem: 'All',
      salesRows: null,

      // X-report defaults
      xDate: '',
      xReportTotalsLabel: '',
      xReportRows: null,

      // Restock report defaults
      restockRows: null,

      // Product usage report defaults
      usageStart: '',
      usageEnd: '',
      usageRows: null
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Database error');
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

app.get('/api/menu', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, category, price FROM menu_items ORDER BY id');
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Could not load menu' });
  }
});

app.post('/api/orders', async (req, res) => {
  const { source, items } = req.body;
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
      `INSERT INTO kiosk_orders (customer_id, source, subtotal, tax, total)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [customerId, source || 'kiosk', subtotal, tax, total]);
    const orderId = o.rows[0].id;

    for (const l of lines) {
      await client.query(
        `INSERT INTO kiosk_order_items
           (order_id, menu_item_id, size, sugar, ice, toppings, price, is_reward)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [orderId, l.id, l.size, l.sugar, l.ice, l.toppings, l.price, l.isReward]);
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
/*
app.get('/api/kitchen/orders', async(req, res) =>{
  try{
    const {rows} = await pool.query('SELECT o.id, o.source, o.order_time AS created_at, json_agg(json_build_object('name', m.name, 'quantity', 1, 'customizations', concat_ws('.', NULLIF(i.size,''),'Sugar: '  || NULLIF(i.sugar, ''), 'Ice: '|| NULLIF(i.ice, ''), NULLIF(array_to_string(i.toppings, ', '), ''))
                                    
    );
  }
}
*/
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
    res.json({ reply: data.candidates?.[0]?.content?.parts?.[0]?.text || 'Sorry, please try again!'});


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
