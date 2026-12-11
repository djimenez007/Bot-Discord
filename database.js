const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// Inicializar base de datos SQLite
// En Railway la base va en el volumen (DB_PATH=/data/bot_futbol.db); en tu PC queda junto al bot.
const dbPath = process.env.DB_PATH || path.join(__dirname, 'bot_futbol.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// Habilitar claves foráneas
db.pragma('foreign_keys = ON');

// 1. Tabla de Usuarios
db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        coins INTEGER DEFAULT 0,
        last_claim INTEGER DEFAULT 0
    )
`);

// 2. Tabla de Cartas de Jugadores
db.exec(`
    CREATE TABLE IF NOT EXISTS cards (
        card_id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        pos TEXT NOT NULL,
        overall INTEGER NOT NULL,
        rarity TEXT NOT NULL,
        category INTEGER DEFAULT 3,
        sho INTEGER NOT NULL,
        pas INTEGER NOT NULL,
        dri INTEGER NOT NULL,
        def INTEGER NOT NULL,
        giq INTEGER NOT NULL,
        aer INTEGER NOT NULL,
        price INTEGER NOT NULL,
        image_url TEXT
    )
`);


// Limpieza: las columnas passive y ultimate ya no se usan; si la base vieja las tiene, se borran
for (const col of ['passive', 'ultimate']) {
  try {
    db.exec(`ALTER TABLE cards DROP COLUMN ${col};`);
  } catch (e) {}
}

// 3. Tabla de Inventario
db.exec(`
    CREATE TABLE IF NOT EXISTS inventory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        card_id INTEGER NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(user_id) ON DELETE CASCADE,
        FOREIGN KEY(card_id) REFERENCES cards(card_id) ON DELETE CASCADE
    )
`);

// 4. Tabla de Plantillas Titulares
db.exec(`
    CREATE TABLE IF NOT EXISTS squads (
        user_id TEXT PRIMARY KEY,
        gk_id INTEGER,
        lb_id INTEGER,
        rb_id INTEGER,
        cm_id INTEGER,
        lf_id INTEGER,
        cf_id INTEGER,
        rf_id INTEGER,
        FOREIGN KEY(user_id) REFERENCES users(user_id) ON DELETE CASCADE,
        FOREIGN KEY(gk_id) REFERENCES cards(card_id) ON DELETE SET NULL,
        FOREIGN KEY(lb_id) REFERENCES cards(card_id) ON DELETE SET NULL,
        FOREIGN KEY(rb_id) REFERENCES cards(card_id) ON DELETE SET NULL,
        FOREIGN KEY(cm_id) REFERENCES cards(card_id) ON DELETE SET NULL,
        FOREIGN KEY(lf_id) REFERENCES cards(card_id) ON DELETE SET NULL,
        FOREIGN KEY(cf_id) REFERENCES cards(card_id) ON DELETE SET NULL,
        FOREIGN KEY(rf_id) REFERENCES cards(card_id) ON DELETE SET NULL
    )
`);

// Sincronizar cartas con cards.json en cada arranque:
// - las cartas nuevas del JSON se agregan (sin borrar usuarios ni inventarios)
// - las que ya existen (mismo nombre) se actualizan con las stats del JSON
const jsonPath = path.join(__dirname, 'cards.json');

if (fs.existsSync(jsonPath)) {
    const cardsData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

    const findCard = db.prepare('SELECT card_id FROM cards WHERE name = ?');
    const insertCard = db.prepare(`
        INSERT INTO cards (name, pos, overall, rarity, category, sho, pas, dri, def, giq, aer, price, image_url)
        VALUES (@name, @pos, @overall, @rarity, @category, @sho, @pas, @dri, @def, @giq, @aer, @price, @image_url)
    `);
    const updateCard = db.prepare(`
        UPDATE cards SET pos = @pos, overall = @overall, rarity = @rarity, category = @category,
            sho = @sho, pas = @pas, dri = @dri, def = @def, giq = @giq, aer = @aer, price = @price, image_url = @image_url
        WHERE card_id = @card_id
    `);

    const sync = db.transaction((cards) => {
        let added = 0, updated = 0;
        for (const card of cards) {
            card.category = card.category !== undefined ? card.category : 3;
            const row = findCard.get(card.name);
            if (row) { updateCard.run({ ...card, card_id: row.card_id }); updated++; }
            else { insertCard.run(card); added++; }
        }
        return { added, updated };
    });

    const { added, updated } = sync(cardsData);
    console.log(`🌱 Cartas sincronizadas con cards.json: ${added} nuevas, ${updated} actualizadas.`);
} else {
    console.warn('⚠️ No se encontró el archivo cards.json para cargar las cartas.');
}

module.exports = db;