// db.js
const Database = require('better-sqlite3')

const db = new Database('bot.sqlite')

db.exec(`
CREATE TABLE IF NOT EXISTS chats (
  chat_id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL,
  from_place TEXT NOT NULL,
  to_place TEXT NOT NULL,
  depart_time TEXT NOT NULL,
  missing_seats INTEGER NOT NULL,
  car_type TEXT NOT NULL,
  loop_minutes INTEGER NOT NULL,
  driver_phone TEXT,
  driver_tg TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`)

// ===== MIGRATION: eski DB bo‘lsa ustunlarni qo‘shib qo‘yadi =====
function ensureColumn(table, column, typeSql) {
	const cols = db.prepare(`PRAGMA table_info(${table})`).all()
	const exists = cols.some(c => c.name === column)
	if (!exists) {
		db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeSql}`)
	}
}

ensureColumn('ads', 'driver_phone', 'TEXT')
ensureColumn('ads', 'driver_tg', 'TEXT')

module.exports = db
