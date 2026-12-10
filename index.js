require("dotenv").config();
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const path = require("path");
const fs = require("fs");
const config = require("./config.json");
const db = require("./database");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const formatPrice = (amount) => {
  if (amount === undefined || amount === null) return "0";
  return amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
};

/**
 * Carga de imágenes de forma segura con encodeURI y manejo de errores
 */
async function safeLoadImage(src) {
  if (!src) throw new Error("Image source is undefined or empty");

  if (typeof src === "string" && src.startsWith("http")) {
    const sanitizedUrl = encodeURI(src);
    return await loadImage(sanitizedUrl);
  }

  // Si es una ruta local o relativa
  let localPath = src;
  if (!path.isAbsolute(src)) {
    localPath = path.join(__dirname, "assets", path.basename(src));
  }

  if (!fs.existsSync(localPath)) {
    throw new Error(`Local file does not exist: ${localPath}`);
  }

  return await loadImage(localPath);
}

// Map de emojis actualizados con las nuevas cartas
const PACK_ICONS = {
  mythic: "<:mythiccard:1545312600353407026>",
  legendary: "<:goldcard:1545312598814236693>",
  epic: "<:epiccard:1545312596964675656>",
  rare: "<:rarecard:1545312597954404363>",
  common: "<:basiccard:1545312601439993936>",
};

// Iconos específicos para los sobres en la tienda (utilizan los mismos de PACK_ICONS)
// stockMin/stockMax: cada hora la tienda se reabastece con una cantidad al azar entre esos límites.
// Un sobre sin cartas registradas en su rango no aparece en la tienda.
const shopPacks = [
  { id: "mythic", icon: PACK_ICONS.mythic, name: "Mythic Pack", minOvr: 99, maxOvr: 110, price: 5000000, description: "Contains cards between 99 - 110 OVR.", stockMin: 0, stockMax: 1 },
  { id: "legendary", icon: PACK_ICONS.legendary, name: "Legendary Pack", minOvr: 90, maxOvr: 98, price: 2000000, description: "Contains cards between 90 - 98 OVR.", stockMin: 1, stockMax: 2 },
  { id: "epic", icon: PACK_ICONS.epic, name: "Epic Pack", minOvr: 83, maxOvr: 89, price: 800000, description: "Contains cards between 83 - 89 OVR.", stockMin: 2, stockMax: 5 },
  { id: "rare", icon: PACK_ICONS.rare, name: "Rare Pack", minOvr: 75, maxOvr: 82, price: 300000, description: "Contains cards between 75 - 82 OVR.", stockMin: 4, stockMax: 10 },
  { id: "common", icon: PACK_ICONS.common, name: "Common Pack", minOvr: 65, maxOvr: 74, price: 100000, description: "Contains cards between 65 - 74 OVR.", stockMin: 8, stockMax: 20 },
];

// ---------- Stock de la tienda (se guarda en la base de datos, rota cada hora) ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS shop_stock (
    pack_id TEXT PRIMARY KEY,
    stock INTEGER NOT NULL,
    rotation INTEGER NOT NULL
  )
`);

const SHOP_ROTATION_MS = 60 * 60 * 1000;
const currentRotation = () => Math.floor(Date.now() / SHOP_ROTATION_MS);
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

function packHasCards(pack) {
  return db.prepare("SELECT COUNT(*) AS n FROM cards WHERE overall BETWEEN ? AND ?").get(pack.minOvr, pack.maxOvr).n > 0;
}

// Devuelve los sobres disponibles con su stock de esta hora (los crea si cambió la hora)
function getShopStock() {
  const rotation = currentRotation();
  const getRow = db.prepare("SELECT * FROM shop_stock WHERE pack_id = ?");
  const upsert = db.prepare(
    "INSERT INTO shop_stock (pack_id, stock, rotation) VALUES (?, ?, ?) ON CONFLICT(pack_id) DO UPDATE SET stock = excluded.stock, rotation = excluded.rotation"
  );
  const result = [];
  for (const pack of shopPacks) {
    if (!packHasCards(pack)) continue;
    let row = getRow.get(pack.id);
    if (!row || row.rotation !== rotation) {
      const stock = randInt(pack.stockMin, pack.stockMax);
      upsert.run(pack.id, stock, rotation);
      row = { pack_id: pack.id, stock, rotation };
    }
    result.push({ ...pack, stock: row.stock });
  }
  return result;
}

// Compra atómica: descuenta stock y monedas y entrega la carta en una sola transacción
const buyPackTx = db.transaction((userId, pack) => {
  const rotation = currentRotation();
  const row = db.prepare("SELECT * FROM shop_stock WHERE pack_id = ?").get(pack.id);
  if (!row || row.rotation !== rotation || row.stock <= 0) return { error: "soldout" };
  const user = db.prepare("SELECT coins FROM users WHERE user_id = ?").get(userId);
  if (!user || user.coins < pack.price) return { error: "coins", coins: user ? user.coins : 0 };
  const cards = db.prepare("SELECT * FROM cards WHERE overall BETWEEN ? AND ?").all(pack.minOvr, pack.maxOvr);
  if (cards.length === 0) return { error: "nocards" };
  // las cartas más bajas del rango salen más seguido que las más altas
  const weights = cards.map((c) => Math.pow(0.82, c.overall - pack.minOvr));
  let r = Math.random() * weights.reduce((a, b) => a + b, 0);
  let card = cards[cards.length - 1];
  for (let i = 0; i < cards.length; i++) {
    if (r < weights[i]) { card = cards[i]; break; }
    r -= weights[i];
  }
  db.prepare("UPDATE shop_stock SET stock = stock - 1 WHERE pack_id = ?").run(pack.id);
  db.prepare("UPDATE users SET coins = coins - ? WHERE user_id = ?").run(pack.price, userId);
  db.prepare("INSERT INTO inventory (user_id, card_id) VALUES (?, ?)").run(userId, card.card_id);
  return { card, stockLeft: row.stock - 1, coinsLeft: user.coins - pack.price };
});

// ---------- Economía ----------
const CLAIM_COOLDOWN_MS = 30 * 60 * 1000;             // /claim cada 30 minutos
const MATCH_REWARD = { win: 75000, draw: 30000, loss: 10000 };
const MATCH_REWARD_COOLDOWN_MS = 10 * 60 * 1000;      // recompensa de partido cada 10 minutos
const lastMatchReward = new Map();
const playersInMatch = new Set();                     // evita partidos simultáneos del mismo usuario

function getPackIconByOvr(ovr) {
  if (ovr >= 99) return PACK_ICONS.mythic;
  if (ovr >= 90) return PACK_ICONS.legendary;
  if (ovr >= 83) return PACK_ICONS.epic;
  if (ovr >= 75) return PACK_ICONS.rare;
  return PACK_ICONS.common;
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const commands = [
  new SlashCommandBuilder()
    .setName("claim")
    .setDescription("Claim a random player card."),
  new SlashCommandBuilder()
    .setName("inventory")
    .setDescription("Display your obtained cards in your club."),
  new SlashCommandBuilder()
    .setName("team")
    .setDescription("Display your starting lineup on the pitch."),
  new SlashCommandBuilder()
    .setName("setlineup")
    .setDescription("Assign a player from your club to their natural position in the lineup.")
    .addStringOption((option) =>
      option
        .setName("player")
        .setDescription("Name of the player you want to align")
        .setRequired(true)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName("match")
    .setDescription("Play a simulated match against another user.")
    .addUserOption((option) =>
      option
        .setName("opponent")
        .setDescription("The user you want to play against")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("sell")
    .setDescription("Sell a card from your inventory by name.")
    .addStringOption((option) =>
      option
        .setName("player")
        .setDescription("Name of the player you want to sell")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Remove a player from your starting lineup.")
    .addStringOption((option) =>
      option
        .setName("player")
        .setDescription("Name of the player you want to remove from lineup")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("shop")
    .setDescription("Display available cards in the shop (refreshes hourly).")
    .addStringOption((option) =>
      option
        .setName("buy")
        .setDescription("Name of the pack you want to buy")
        .setRequired(false)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("Display your club profile, balance, and statistics."),
  new SlashCommandBuilder()
    .setName("giveallcards")
    .setDescription("Grant all registered cards to a specific user (Admin Only).")
    .addUserOption((option) =>
      option
        .setName("user")
        .setDescription("The user who will receive all cards")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("fuse")
    .setDescription("Fuse 3 copies of the same card to obtain a guaranteed higher OVR card.")
    .addStringOption((option) =>
      option
        .setName("player")
        .setDescription("Name of the player you have 3 or more copies of")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("card_info")
    .setDescription("Display detailed information about a specific card.")
    .addStringOption((option) =>
      option
        .setName("card")
        .setDescription("Name of the card you want to inspect")
        .setRequired(true)
        .setAutocomplete(true)
    ),
].map((command) => command.toJSON());

client.once("ready", async () => {
  console.log(`✅ Bot online as: ${client.user.tag}`);

  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
  try {
    await rest.put(Routes.applicationCommands(config.clientId), {
      body: commands,
    });
    console.log("✅ Commands registered successfully.");
  } catch (error) {
    console.error("Error registering commands:", error);
  }
});

// Centro de cada carta en pitch.png (1485x835). Simétrico respecto al centro de la cancha (x = 757).
// scale = tamaño de la imagen de carta (1024 px) en la cancha; un poco más chicas al fondo por la perspectiva.
const POSITIONS_MAP = {
  cf_id: { x: 757, y: 138, scale: 0.27 },
  lf_id: { x: 427, y: 182, scale: 0.27 },
  rf_id: { x: 1087, y: 182, scale: 0.27 },
  cm_id: { x: 757, y: 378, scale: 0.285 },
  lb_id: { x: 472, y: 515, scale: 0.30 },
  rb_id: { x: 1042, y: 515, scale: 0.30 },
  gk_id: { x: 757, y: 648, scale: 0.31 },
};

const POS_TO_COLUMN = {
  GK: "gk_id",
  LB: "lb_id",
  RB: "rb_id",
  CM: "cm_id",
  LF: "lf_id",
  CF: "cf_id",
  RF: "rf_id",
};

function getCategoryStars(category) {
  const starsCount = parseInt(category, 10);
  if (isNaN(starsCount) || starsCount < 1) return "⭐";
  return "⭐".repeat(starsCount);
}

function getUserSquad(userId) {
  const squad = db
    .prepare("SELECT * FROM squads WHERE user_id = ?")
    .get(userId);
  if (!squad) return null;

  const positions = [
    "gk_id",
    "lb_id",
    "rb_id",
    "cm_id",
    "lf_id",
    "cf_id",
    "rf_id",
  ];
  const team = {};

  positions.forEach((posKey) => {
    const cardId = squad[posKey];
    if (cardId) {
      const card = db
        .prepare("SELECT * FROM cards WHERE card_id = ?")
        .get(cardId);
      const posClean = posKey.replace("_id", "");
      team[posClean] = card || null;
    }
  });

  return team;
}

client.on("interactionCreate", async (interaction) => {
  if (interaction.isAutocomplete()) {
    const focusedOption = interaction.options.getFocused(true);

    if (interaction.commandName === "setlineup" && focusedOption.name === "player") {
      const focusedValue = focusedOption.value.toLowerCase();
      const userId = interaction.user.id;

      try {
        const userCards = db
          .prepare(
            `
            SELECT DISTINCT cards.name, cards.pos, cards.overall 
            FROM inventory 
            JOIN cards ON inventory.card_id = cards.card_id 
            WHERE inventory.user_id = ? AND LOWER(cards.name) LIKE ?
            LIMIT 25
          `
          )
          .all(userId, `%${focusedValue}%`);

        const choices = userCards.map((card) => ({
          name: `${card.name} [${card.pos}] - OVR ${card.overall}`,
          value: card.name,
        }));

        await interaction.respond(choices);
      } catch (error) {
        console.error("Error in autocomplete for /setlineup:", error);
      }
    }

    if (interaction.commandName === "card_info" && focusedOption.name === "card") {
      const focusedValue = focusedOption.value.toLowerCase();

      try {
        const cardsList = db
          .prepare(
            `
            SELECT name, pos, overall 
            FROM cards 
            WHERE LOWER(name) LIKE ?
            LIMIT 25
          `
          )
          .all(`%${focusedValue}%`);

        const choices = cardsList.map((card) => ({
          name: `${card.name} [${card.pos}] - OVR ${card.overall}`,
          value: card.name,
        }));

        await interaction.respond(choices);
      } catch (error) {
        console.error("Error in autocomplete for /card_info:", error);
      }
    }

    if (interaction.commandName === "shop" && focusedOption.name === "buy") {
      const focusedValue = focusedOption.value.toLowerCase();
      try {
        const filtered = getShopStock().filter(
          (p) =>
            p.id.toLowerCase().includes(focusedValue) ||
            p.name.toLowerCase().includes(focusedValue)
        );
        return await interaction.respond(
          filtered.map((p) => ({
            name: `${p.id.toUpperCase()} - ${formatPrice(p.price)} Coins - ${p.stock > 0 ? `${p.stock} left` : "SOLD OUT"}`,
            value: p.id,
          }))
        );
      } catch (error) {
        console.error("Error in autocomplete for /shop:", error);
      }
    }

    return;
  }

  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === "card_info") {
    try {
      await interaction.deferReply();

      const cardNameInput = interaction.options.getString("card").trim();

      const card = db
        .prepare("SELECT * FROM cards WHERE LOWER(name) = LOWER(?) LIMIT 1")
        .get(cardNameInput);

      if (!card) {
        return interaction.editReply({
          content: `❌ Could not find any card named \`${cardNameInput}\`.`,
        });
      }

      const monedaIcon = "<:moneda:1545283928515022909>";
      const categoryStarsDisplay = getCategoryStars(card.category);
      const packIcon = getPackIconByOvr(card.overall);

      const embed = new EmbedBuilder()
        .setTitle(`${card.name} ${packIcon}`)
        .setColor("#FFD700")
        .addFields(
          { name: "POS", value: `\`${card.pos}\``, inline: true },
          { name: "OVR", value: `\`${card.overall}\``, inline: true },
          { name: "Rarity", value: `\`${card.rarity ? card.rarity.toUpperCase() : "N/A"}\``, inline: true },
          { name: "Category", value: `${categoryStarsDisplay}`, inline: true },
          {
            name: "Market Value",
            value: `${monedaIcon} \`${formatPrice(card.price)}\``,
            inline: false,
          }
        );

      const files = [];
      const cardImgSrc = card.image_url || card.image;
      if (cardImgSrc) {
        try {
          if (cardImgSrc.startsWith("http")) {
            embed.setImage(encodeURI(cardImgSrc));
          } else {
            const imagePath = path.join(__dirname, "assets", path.basename(cardImgSrc));
            if (fs.existsSync(imagePath)) {
              const attachment = new AttachmentBuilder(imagePath, { name: path.basename(cardImgSrc) });
              files.push(attachment);
              embed.setImage(`attachment://${path.basename(cardImgSrc)}`);
            }
          }
        } catch (err) {
          console.error(`❌ Error rendering image for card_info (${card.name}):`, err);
        }
      }

      await interaction.editReply({ embeds: [embed], files });
    } catch (error) {
      console.error("Error in /card_info:", error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({
          content: "❌ An error occurred while retrieving card information.",
        });
      } else {
        await interaction.reply({
          content: "❌ An error occurred while retrieving card information.",
          flags: 64,
        });
      }
    }
  }

  if (interaction.commandName === "team") {
    try {
      await interaction.deferReply();

      const userId = interaction.user.id;
      const squad = db
        .prepare("SELECT * FROM squads WHERE user_id = ?")
        .get(userId);

      const pitchPath = path.join(__dirname, "assets", "pitch.png");
      let pitchImage;
      try {
        pitchImage = await safeLoadImage(pitchPath);
      } catch (err) {
        console.error("❌ Failed to load pitch background image:", err);
        throw err;
      }

      const canvas = createCanvas(pitchImage.width, pitchImage.height);
      const ctx = canvas.getContext("2d");

      ctx.drawImage(pitchImage, 0, 0, canvas.width, canvas.height);

      const lineupText = [];

      if (squad) {
        const positionLabels = {
          cf_id: "CF",
          lf_id: "LF",
          rf_id: "RF",
          cm_id: "CM",
          lb_id: "LB",
          rb_id: "RB",
          gk_id: "GK"
        };

        const orderedPositions = [
          "cf_id",
          "lf_id",
          "rf_id",
          "cm_id",
          "lb_id",
          "rb_id",
          "gk_id"
        ];

        for (const posKey of orderedPositions) {
          const coords = POSITIONS_MAP[posKey];
          const cardId = squad[posKey];
          const posLabel = positionLabels[posKey] || posKey;

          if (cardId) {
            const card = db
              .prepare("SELECT * FROM cards WHERE card_id = ?")
              .get(cardId);

            if (card) {
              const packIcon = getPackIconByOvr(card.overall);
              lineupText.push(`**${posLabel}:** ${packIcon} **${card.name}** - OVR \`${card.overall}\``);

              const cardImgSrc = card.image_url || card.image;
              if (cardImgSrc) {
                try {
                  const cardImg = await safeLoadImage(cardImgSrc);

                  // La carta ocupa el centro del png (x 50%, y 52%): se ancla ahí para que quede alineada.
                  const drawW = cardImg.width * coords.scale;
                  const drawH = cardImg.height * coords.scale;
                  const drawX = coords.x - drawW * 0.5;
                  const drawY = coords.y - drawH * 0.52;
                  ctx.save();
                  ctx.shadowColor = "rgba(0, 0, 0, 0.55)"; // sombra para que la carta "salga" de la cancha
                  ctx.shadowBlur = 28;
                  ctx.shadowOffsetX = 8;
                  ctx.shadowOffsetY = 16;
                  ctx.drawImage(cardImg, drawX, drawY, drawW, drawH);
                  ctx.restore();
                } catch (imgErr) {
                  console.error(
                    `❌ Error loading image for card "${card.name}" (ID: ${card.card_id}, SRC: "${cardImgSrc}"):`,
                    imgErr.message
                  );
                }
              }
            } else {
              lineupText.push(`**${posLabel}:** *Empty*`);
            }
          } else {
            lineupText.push(`**${posLabel}:** *Empty*`);
          }
        }
      } else {
        lineupText.push("*No squad configured yet.*");
      }

      const buffer = canvas.toBuffer("image/png");
      const attachment = new AttachmentBuilder(buffer, {
        name: "squad_pitch.png",
      });

      const embed = new EmbedBuilder()
        .setTitle(`📋 ${interaction.user.username}'s Lineup`)
        .setColor("#2ECC71")
        .setDescription(lineupText.join("\n"))
        .setImage("attachment://squad_pitch.png");

      await interaction.editReply({ embeds: [embed], files: [attachment] });
    } catch (error) {
      console.error("Error in /team:", error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({
          content: "❌ An error occurred while generating your team layout.",
        });
      } else {
        await interaction.reply({
          content: "❌ An error occurred while generating your team layout.",
          flags: 64,
        });
      }
    }
  }

  if (interaction.commandName === "giveallcards") {
    const MY_DISCORD_ID = "1120089949312647208";

    if (interaction.user.id !== MY_DISCORD_ID) {
      return interaction.reply({
        content: "❌ This command does not exist or you lack permissions to execute it.",
        flags: 64,
      });
    }

    try {
      await interaction.deferReply({ flags: 64 });
    } catch (e) {
      return;
    }

    const targetUser = interaction.options.getUser("user");

    try {
      const insertUser = db.prepare(
        "INSERT OR IGNORE INTO users (user_id) VALUES (?)"
      );
      insertUser.run(targetUser.id);

      const allCards = db.prepare("SELECT card_id FROM cards").all();

      if (allCards.length === 0) {
        return await interaction.editReply({
          content: "⚠️ There are no cards registered in the database.",
        });
      }

      const insertInventory = db.prepare(
        "INSERT INTO inventory (user_id, card_id) VALUES (?, ?)"
      );

      const grantAllTransaction = db.transaction((cardsList, userId) => {
        for (const card of cardsList) {
          insertInventory.run(userId, card.card_id);
        }
      });

      grantAllTransaction(allCards, targetUser.id);

      await interaction.editReply({
        content: `✅ Successfully granted **all cards** (${allCards.length} in total) to **${targetUser.username}**.`,
      });
    } catch (error) {
      console.error("Error granting all cards:", error);
      await interaction.editReply({
        content: "❌ An error occurred while adding the cards to the database.",
      });
    }
  }

  if (interaction.commandName === "claim") {
    try {
      await interaction.deferReply();
    } catch (e) {
      return;
    }

    const userId = interaction.user.id;
    const now = Date.now();

    let user = db.prepare("SELECT * FROM users WHERE user_id = ?").get(userId);
    if (!user) {
      db.prepare("INSERT INTO users (user_id, last_claim) VALUES (?, ?)").run(userId, 0);
      user = { user_id: userId, last_claim: 0 };
    }

    const nextClaim = (user.last_claim || 0) + CLAIM_COOLDOWN_MS;
    if (now < nextClaim) {
      return interaction.editReply({
        content: `⏳ You already claimed a card. Next claim <t:${Math.floor(nextClaim / 1000)}:R>.`,
      });
    }

    // probabilidades por rareza; si un rango no tiene cartas se pasa al siguiente que sí tenga
    const tiers = [
      { min: 99, max: 110, chance: 0.5 },
      { min: 90, max: 98, chance: 2.5 },
      { min: 83, max: 89, chance: 12 },
      { min: 75, max: 82, chance: 35 },
      { min: 65, max: 74, chance: 50 },
    ].filter((tier) => db.prepare("SELECT COUNT(*) AS n FROM cards WHERE overall BETWEEN ? AND ?").get(tier.min, tier.max).n > 0);

    let minOvr = 65, maxOvr = 74;
    if (tiers.length > 0) {
      let roll = Math.random() * tiers.reduce((s, tier) => s + tier.chance, 0);
      for (const tier of tiers) {
        if (roll < tier.chance) { minOvr = tier.min; maxOvr = tier.max; break; }
        roll -= tier.chance;
      }
    }

    let availableCards = db
      .prepare("SELECT * FROM cards WHERE overall BETWEEN ? AND ?")
      .all(minOvr, maxOvr);

    if (!availableCards || availableCards.length === 0) {
      availableCards = db.prepare("SELECT * FROM cards").all();
    }

    if (!availableCards || availableCards.length === 0) {
      return interaction.editReply({
        content: "❌ There are no cards registered in the database.",
      });
    }

    const card = availableCards[Math.floor(Math.random() * availableCards.length)];

    db.prepare("INSERT INTO inventory (user_id, card_id) VALUES (?, ?)").run(userId, card.card_id);
    db.prepare("UPDATE users SET last_claim = ? WHERE user_id = ?").run(now, userId);

    const llamas = "<a:llamas:1545239096220192798>";
    const monedaIcon = "<:moneda:1545283928515022909>";
    const categoryStarsDisplay = getCategoryStars(card.category);
    
    const packIcon = getPackIconByOvr(card.overall);

    const embed = new EmbedBuilder()
      .setTitle(`${llamas} You obtained ${card.name}! ${packIcon}`)
      .setColor("#FFD700")
      .addFields(
        { name: "POS", value: `\`${card.pos}\``, inline: true },
        { name: "OVR", value: `\`${card.overall}\``, inline: true },
        { name: "Rarity", value: `\`${card.rarity ? card.rarity.toUpperCase() : "N/A"}\``, inline: true },
        { name: "Category", value: `${categoryStarsDisplay}`, inline: true },
        {
          name: "Market Value",
          value: `${monedaIcon} \`${formatPrice(card.price)}\``,
          inline: false,
        }
      );

    const files = [];
    const cardImgSrc = card.image_url || card.image;
    if (cardImgSrc) {
      try {
        if (cardImgSrc.startsWith("http")) {
          embed.setImage(encodeURI(cardImgSrc));
        } else {
          const imagePath = path.join(__dirname, "assets", path.basename(cardImgSrc));
          if (fs.existsSync(imagePath)) {
            const attachment = new AttachmentBuilder(imagePath, { name: path.basename(cardImgSrc) });
            files.push(attachment);
            embed.setImage(`attachment://${path.basename(cardImgSrc)}`);
          }
        }
      } catch (err) {
        console.error(`❌ Error rendering image for claim (${card.name}):`, err);
      }
    }

    await interaction.editReply({ embeds: [embed], files });
  }

  if (interaction.commandName === "inventory") {
    const inventoryIcon = "<:inventario:1545274824300044308>";

    try {
      const userId = interaction.user.id;

      const rawItems = db
        .prepare(
          `
            SELECT cards.* 
            FROM inventory 
            JOIN cards ON inventory.card_id = cards.card_id 
            WHERE inventory.user_id = ?
            ORDER BY cards.overall DESC
          `
        )
        .all(userId);

      if (!rawItems || rawItems.length === 0) {
        return interaction.reply({
          content: "Your inventory is empty.",
          flags: 64,
        });
      }

      const cardMap = new Map();
      rawItems.forEach((card) => {
        if (cardMap.has(card.card_id)) {
          cardMap.get(card.card_id).count += 1;
        } else {
          cardMap.set(card.card_id, { ...card, count: 1 });
        }
      });

      const items = Array.from(cardMap.values());
      const ITEMS_PER_PAGE = 10;
      const totalPages = Math.ceil(items.length / ITEMS_PER_PAGE);
      let currentPage = 0;

      const generateEmbed = (page) => {
        const start = page * ITEMS_PER_PAGE;
        const pageItems = items.slice(start, start + ITEMS_PER_PAGE);

        let description = "Cards Inventory:\n\n";
        pageItems.forEach((card) => {
          const packIcon = getPackIconByOvr(card.overall);
          const countTag = card.count > 1 ? ` x${card.count}` : " x1";
          description += `${packIcon} **${card.name}** [${card.pos}] - OVR **${card.overall}**${countTag}\n`;
        });

        return new EmbedBuilder()
          .setTitle(`${inventoryIcon} ${interaction.user.username}'s Inventory`)
          .setColor("#2B2D31")
          .setDescription(description)
          .setFooter({
            text: `Page ${page + 1} of ${totalPages}`,
          });
      };

      if (totalPages <= 1) {
        return interaction.reply({ embeds: [generateEmbed(0)] });
      }

      const getButtons = (page) => {
        return new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("inv_prev")
            .setLabel("◀")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === 0),
          new ButtonBuilder()
            .setCustomId("inv_next")
            .setLabel("▶")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === totalPages - 1),
          new ButtonBuilder()
            .setCustomId("inv_filter")
            .setLabel("CARDS")
            .setStyle(ButtonStyle.Success)
            .setDisabled(true)
        );
      };

      const response = await interaction.reply({
        embeds: [generateEmbed(currentPage)],
        components: [getButtons(currentPage)],
        withResponse: true,
      });

      const collector = response.resource.message.createMessageComponentCollector({
        filter: (i) => i.user.id === interaction.user.id,
        time: 60000,
      });

      collector.on("collect", async (i) => {
        if (i.customId === "inv_prev") {
          currentPage = Math.max(0, currentPage - 1);
        } else if (i.customId === "inv_next") {
          currentPage = Math.min(totalPages - 1, currentPage + 1);
        }

        await i.update({
          embeds: [generateEmbed(currentPage)],
          components: [getButtons(currentPage)],
        });
      });

      collector.on("end", async () => {
        const disabledButtons = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("inv_prev")
            .setLabel("◀")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
          new ButtonBuilder()
            .setCustomId("inv_next")
            .setLabel("▶")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
          new ButtonBuilder()
            .setCustomId("inv_filter")
            .setLabel("CARDS")
            .setStyle(ButtonStyle.Success)
            .setDisabled(true)
        );
        await interaction
          .editReply({ components: [disabledButtons] })
          .catch(() => {});
      });
    } catch (error) {
      console.error("Error in /inventory:", error);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "An error occurred while loading the inventory.",
          flags: 64,
        });
      }
    }
  }

  if (interaction.commandName === "setlineup") {
    const userId = interaction.user.id;
    const playerNameInput = interaction.options.getString("player").trim();

    const owned = db
      .prepare(
        `
            SELECT inventory.card_id, cards.name, cards.pos, cards.card_id
            FROM inventory 
            JOIN cards ON inventory.card_id = cards.card_id 
            WHERE inventory.user_id = ? AND LOWER(cards.name) = LOWER(?)
            LIMIT 1
        `
      )
      .get(userId, playerNameInput);

    if (!owned) {
      return interaction.reply({
        content: `❌ You do not own any player named \`${playerNameInput}\` in your inventory.`,
        flags: 64,
      });
    }

    const positionKey = POS_TO_COLUMN[owned.pos.toUpperCase()];
    if (!positionKey) {
      return interaction.reply({
        content: `❌ The position \`${owned.pos}\` for this player is invalid for the lineup.`,
        flags: 64,
      });
    }

    let squad = db
      .prepare("SELECT * FROM squads WHERE user_id = ?")
      .get(userId);
    if (!squad) {
      db.prepare("INSERT INTO squads (user_id) VALUES (?)").run(userId);
      squad = db.prepare("SELECT * FROM squads WHERE user_id = ?").get(userId);
    }

    if (squad[positionKey] && squad[positionKey] !== owned.card_id) {
      const currentOccupant = db
        .prepare("SELECT name FROM cards WHERE card_id = ?")
        .get(squad[positionKey]);
      const occupantName = currentOccupant
        ? currentOccupant.name
        : "another player";
      return interaction.reply({
        content: `⚠️ The \`${owned.pos}\` position is already occupied by \`${occupantName}\`. To replace them, clear the position or sell the player.`,
        flags: 64,
      });
    }

    db.prepare(`UPDATE squads SET ${positionKey} = ? WHERE user_id = ?`).run(
      owned.card_id,
      userId
    );

    return interaction.reply({
      content: `⚽ \`${owned.name}\` successfully assigned to their natural position (\`${owned.pos}\`).`,
    });
  }

 if (interaction.commandName === "match") {
    const homeUser = interaction.user;
    const awayUser = interaction.options.getUser("opponent");

    if (awayUser.id === homeUser.id) {
      return interaction.reply({
        content: "❌ You cannot play against yourself.",
        flags: 64,
      });
    }

    const homeTeam = getUserSquad(homeUser.id);
    const awayTeam = getUserSquad(awayUser.id);

    if (
      !homeTeam ||
      Object.keys(homeTeam).length < 1 ||
      !awayTeam ||
      Object.keys(awayTeam).length < 1
    ) {
      return interaction.reply({
        content: "❌ Both managers must set up their full lineup with `/setlineup` before playing.",
        flags: 64,
      });
    }

    if (playersInMatch.has(homeUser.id) || playersInMatch.has(awayUser.id)) {
      return interaction.reply({
        content: "❌ One of the managers is already playing a match. Wait until it finishes.",
        flags: 64,
      });
    }

    try {
      await interaction.deferReply();
    } catch (e) {
      return;
    }

    playersInMatch.add(homeUser.id);
    playersInMatch.add(awayUser.id);

    const getStat = (player, stat) => (player ? player[stat] || 50 : 0);

    const getOverall = (player) => (player ? player.overall || 50 : 50);

    // =====================================================================
    //  SIMULACIÓN POR JUGADAS (todas las stats cuentan, sin habilidades especiales)
    //  Cada ataque es una cadena de duelos: posesión -> progresión (DRI vs DEF)
    //  -> creación (PAS) -> remate (SHO o AER de cabeza) -> bloqueo -> portero.
    //  Cada duelo compara las stats de los dos jugadores con una curva logística:
    //  14 puntos de diferencia ≈ +23% de probabilidad a favor del mejor (siempre hay sorpresas).
    // =====================================================================
    const sigmoid = (x) => 1 / (1 + Math.exp(-x));
    const rnd = (spread) => (Math.random() * 2 - 1) * spread;
    const EMPTY = 40; // un puesto vacío juega como un jugador muy flojo

    // Calidad de un jugador para una acción, mezclando stats con pesos (0 si no hay jugador)
    const quality = (player, weights) => {
      if (!player) return EMPTY;
      let q = 0;
      let tot = 0;
      for (const [stat, w] of Object.entries(weights)) {
        q += getStat(player, stat) * w;
        tot += w;
      }
      // la media del jugador aporta un poco de "nivel general" a todo
      return (q / tot) * 0.85 + getOverall(player) * 0.15;
    };

    const W = {
      control: { pas: 0.5, giq: 0.3, dri: 0.2 },
      carry: { dri: 0.55, giq: 0.25, pas: 0.2 },
      tackle: { def: 0.6, giq: 0.25, aer: 0.15 },
      pass: { pas: 0.65, giq: 0.35 },
      shot: { sho: 0.65, giq: 0.2, dri: 0.15 },
      header: { aer: 0.55, sho: 0.25, giq: 0.2 },
      gk: { def: 0.45, aer: 0.3, giq: 0.25 },
      gkAir: { aer: 0.45, def: 0.3, giq: 0.25 },
    };

    // Elige un jugador con probabilidad proporcional a (calidad^4): el mejor participa más,
    // pero todos pueden aparecer. bias = bonus por puesto (p. ej. el CF remata más).
    const pick = (team, weights, positions, bias = {}, exclude = null) => {
      const cands = positions
        .map((pos) => ({ pos, card: team[pos] }))
        .filter((c) => c.card && c.card !== exclude);
      if (cands.length === 0) return null;
      const ws = cands.map((c) => Math.pow(quality(c.card, weights) / 50, 4) * (bias[c.pos] || 1));
      let r = Math.random() * ws.reduce((a, b) => a + b, 0);
      for (let i = 0; i < cands.length; i++) {
        if (r < ws[i]) return cands[i];
        r -= ws[i];
      }
      return cands[0];
    };

    // Control del medio campo: decide quién tiene más la pelota
    const teamControl = (team) => {
      const parts = [["cm", 0.45], ["lf", 0.12], ["rf", 0.12], ["cf", 0.07], ["lb", 0.12], ["rb", 0.12]];
      return parts.reduce((s, [pos, w]) => s + quality(team[pos], W.control) * w, 0);
    };

    const homeControl = teamControl(homeTeam);
    const awayControl = teamControl(awayTeam);
    const homeChance = sigmoid((homeControl - awayControl) / 17); // probabilidad de que el ataque sea del local

    const allEvents = [];

    // --- RASTREO DE ESTADÍSTICAS DEL PARTIDO ---
    const matchStats = {
      home: { shots: 0, shotsOnTarget: 0, passes: 0, saves: 0, tackles: 0 },
      away: { shots: 0, shotsOnTarget: 0, passes: 0, saves: 0, tackles: 0 }
    };

    const playerStats = new Map();
    const getPlayerTracker = (player, pos, teamKey) => {
      if (!player) return null;
      const key = `${teamKey}_${player.card_id || player.name}`;
      if (!playerStats.has(key)) {
        playerStats.set(key, {
          name: player.name,
          pos: pos ? pos.toUpperCase() : "CARD",
          teamKey,
          goals: 0,
          assists: 0,
          saves: 0,
          tackles: 0,
          rating: 6.0
        });
      }
      return playerStats.get(key);
    };

    const ATTACK_RATE = 0.26; // ~23 ataques por partido

    for (let min = 1; min <= 90; min++) {
      if (Math.random() >= ATTACK_RATE) continue;

      const isHomeAttacking = Math.random() < homeChance;
      const attackingTeam = isHomeAttacking ? homeTeam : awayTeam;
      const defendingTeam = isHomeAttacking ? awayTeam : homeTeam;
      const atkKey = isHomeAttacking ? "home" : "away";
      const defKey = isHomeAttacking ? "away" : "home";

      matchStats[atkKey].passes += 3 + Math.floor(Math.random() * 4);

      // ---------- 1) PROGRESIÓN: el que conduce (DRI) contra el que marca (DEF) ----------
      const carrierObj = pick(attackingTeam, W.carry, ["cm", "lf", "rf", "cf"], { lf: 1.15, rf: 1.15 });
      if (!carrierObj) continue;
      const carrier = carrierObj.card;

      const markerObj = pick(defendingTeam, W.tackle, ["lb", "rb", "cm"], { cm: 1.2 });
      const marker = markerObj ? markerObj.card : null;

      const carryQ = quality(carrier, W.carry) + rnd(6);
      const markQ = quality(marker, W.tackle) + rnd(6);

      if (marker && Math.random() > sigmoid((carryQ - markQ) / 16 + 0.3)) {
        matchStats[defKey].tackles++;
        const t = getPlayerTracker(marker, markerObj.pos, defKey);
        if (t) { t.tackles++; t.rating += 0.4; }
        const emoji = Math.random() < 0.5 ? "🧱" : "🛡️";
        allEvents.push({ minute: min, text: `\`${min}'\` ${emoji} **${marker.name}**`, type: "defense", team: defKey });
        continue;
      }
      const ct = getPlayerTracker(carrier, carrierObj.pos, atkKey);
      if (ct) ct.rating += 0.1;

      // ---------- 2) CREACIÓN: pase al rematador; centro (cabezazo) o pase al pie ----------
      const assistantObj = pick(attackingTeam, W.pass, ["cm", "lf", "rf", "lb", "rb", "cf"], { cm: 1.3 });
      const assistant = assistantObj ? assistantObj.card : null;
      const isCross = assistantObj && ["lf", "rf", "lb", "rb"].includes(assistantObj.pos) && Math.random() < 0.4;

      const shooterObj = isCross
        ? pick(attackingTeam, W.header, ["cf", "lf", "rf", "cm"], { cf: 1.8 }, assistant)
        : pick(attackingTeam, W.shot, ["cf", "lf", "rf", "cm", "lb", "rb"], { cf: 1.8, lf: 1.2, rf: 1.2, lb: 0.4, rb: 0.4 }, assistant);
      if (!shooterObj) continue;
      const shooter = shooterObj.card;
      const realAssist = assistant && assistant !== shooter ? assistant : null;


      // calidad del pase: un buen pasador deja un remate más limpio
      const passBonus = realAssist ? (quality(realAssist, W.pass) - 75) * 0.2 : -3;
      let shotQ = quality(shooter, isCross ? W.header : W.shot) + passBonus + rnd(7);

      matchStats[atkKey].shots++;

      // ---------- 3) BLOQUEO del último defensor ----------
      const blockerObj = pick(defendingTeam, W.tackle, ["lb", "rb", "cm"], {}, marker);
      const blockQ = quality(blockerObj ? blockerObj.card : null, isCross ? { aer: 0.6, def: 0.4 } : W.tackle) + rnd(6);
      if (blockerObj && Math.random() < sigmoid((blockQ - shotQ) / 14 - 1.4)) {
        matchStats[defKey].tackles++;
        const t = getPlayerTracker(blockerObj.card, blockerObj.pos, defKey);
        if (t) { t.tackles++; t.rating += 0.3; }
        allEvents.push({ minute: min, text: `\`${min}'\` 🛡️ **${blockerObj.card.name}**`, type: "defense", team: defKey });
        continue;
      }

      // ---------- 4) ¿VA AL ARCO? ----------
      // precisión contra la defensa rival en conjunto (presión de LB, RB y CM)
      const defWall = (quality(defendingTeam.lb, W.tackle) + quality(defendingTeam.rb, W.tackle) + quality(defendingTeam.cm, W.tackle)) / 3;
      if (Math.random() > sigmoid((shotQ - defWall) / 14 - 0.1)) {
        const st = getPlayerTracker(shooter, shooterObj.pos, atkKey);
        if (st) st.rating -= 0.1;
        if (Math.random() < 0.5) {
          allEvents.push({ minute: min, text: `\`${min}'\` 💨 **${shooter.name}**`, type: "miss", team: atkKey });
        }
        continue;
      }
      matchStats[atkKey].shotsOnTarget++;

      // ---------- 5) DUELO CON EL PORTERO ----------
      const gk = defendingTeam.gk;
      const gkQ = (gk ? quality(gk, isCross ? W.gkAir : W.gk) : 35) + rnd(6);

      if (Math.random() < sigmoid((shotQ - gkQ) / 15 - 0.5)) {
        const st = getPlayerTracker(shooter, shooterObj.pos, atkKey);
        if (st) { st.goals++; st.rating += 1.2; }
        if (realAssist) {
          const at = getPlayerTracker(realAssist, assistantObj.pos, atkKey);
          if (at) { at.assists++; at.rating += 0.7; }
        }
        if (gk) {
          const gt = getPlayerTracker(gk, "gk", defKey);
          if (gt) gt.rating -= 0.3;
        }
        const head = isCross ? " 🗣️" : "";
        const text = realAssist
          ? `\`${min}'\` ⚽ **${shooter.name}** (${realAssist.name})${head}`
          : `\`${min}'\` ⚽ **${shooter.name}**${head}`;
        allEvents.push({ minute: min, text, type: "goal", team: atkKey });
      } else if (gk) {
        matchStats[defKey].saves++;
        const gt = getPlayerTracker(gk, "gk", defKey);
        if (gt) { gt.saves++; gt.rating += 0.5; }
        const text = `\`${min}'\` 🧤 **${gk.name}**`;
        allEvents.push({ minute: min, text, type: "save", team: defKey });
      }
    }

    let currentHomeGoals = 0;
    let currentAwayGoals = 0;
    let rewardGiven = 0;
    let rewardCooldownUntil = null;

    // Paga al que lanzó el partido según el resultado (con cooldown para que no se abuse)
    const giveMatchReward = () => {
      const now = Date.now();
      const last = lastMatchReward.get(homeUser.id) || 0;
      if (now - last < MATCH_REWARD_COOLDOWN_MS) {
        rewardCooldownUntil = last + MATCH_REWARD_COOLDOWN_MS;
        return;
      }
      const amount = currentHomeGoals > currentAwayGoals ? MATCH_REWARD.win
        : currentHomeGoals === currentAwayGoals ? MATCH_REWARD.draw : MATCH_REWARD.loss;
      db.prepare("INSERT OR IGNORE INTO users (user_id) VALUES (?)").run(homeUser.id);
      db.prepare("UPDATE users SET coins = coins + ? WHERE user_id = ?").run(amount, homeUser.id);
      lastMatchReward.set(homeUser.id, now);
      rewardGiven = amount;
    };
    const homeHtEvents = [];
    const homeFtEvents = [];
    const awayHtEvents = [];
    const awayFtEvents = [];

    const buildEmbed = (minuteLabel, statusLabel, isFinished = false) => {
      let description = `🔵 **${homeUser.username} FC** \`${currentHomeGoals}-${currentAwayGoals}\` **${awayUser.username} FC** 🔴\n`;
      description += `Status: \`${statusLabel}\`\n\n`;

      description += `**${homeUser.username} FC**\n`;
      description += `Manager: \`${homeUser.username}\`\n\n`;
      if (homeHtEvents.length > 0) {
        description += homeHtEvents.join("\n") + "\n";
      }
      description += `------------ HT ------------\n`;
      if (homeFtEvents.length > 0) {
        description += homeFtEvents.join("\n") + "\n";
      }
      description += `------------ FT ------------\n\n`;

      description += `**${awayUser.username} FC**\n`;
      description += `Manager: \`${awayUser.username}\`\n`;
      if (awayHtEvents.length > 0) {
        description += awayHtEvents.join("\n") + "\n";
      }
      description += `------------ HT ------------\n`;
      if (awayFtEvents.length > 0) {
        description += awayFtEvents.join("\n") + "\n";
      }
      description += `------------ FT ------------\n`;

      if (isFinished) {
        description += "\n";
        const coinIcon = "<:moneda:1545283928515022909>";
        const rewardLine = rewardGiven > 0
          ? `\n${coinIcon} **${homeUser.username}** earned \`${formatPrice(rewardGiven)}\` coins.`
          : rewardCooldownUntil
            ? `\n⏳ Rewards are available again <t:${Math.floor(rewardCooldownUntil / 1000)}:R>.`
            : "";
        if (currentHomeGoals > currentAwayGoals) {
          description += `✅ **Result**\nYou won the match!${rewardLine}`;
        } else if (currentHomeGoals === currentAwayGoals) {
          description += `🤝 **Result**\nDraw! Both teams share points.${rewardLine}`;
        } else {
          description += `❌ **Result**\nYou lost the match.${rewardLine}`;
        }
      }

      return new EmbedBuilder()
        .setTitle(`${homeUser.username} vs ${awayUser.username}`)
        .setColor(isFinished ? "#2B2D31" : "#E67E22")
        .setDescription(description);
    };

    // --- FUNCIÓN PARA GENERAR EL EMBED DE ESTADÍSTICAS Y MVP ---
    const buildStatsEmbed = () => {
      const totalPassesHome = Math.max(matchStats.home.passes, 120 + currentHomeGoals * 15);
      const totalPassesAway = Math.max(matchStats.away.passes, 110 + currentAwayGoals * 15);
      const totalPasses = totalPassesHome + totalPassesAway;
      const homePossession = Math.round((totalPassesHome / totalPasses) * 100);
      const awayPossession = 100 - homePossession;

      // Calcular MVP acumulando estadísticas de todos los jugadores que participaron
      let mvp = null;
      let highestRating = -1;

      for (const track of playerStats.values()) {
        const finalRating = Math.min(10, Math.max(5.0, track.rating)).toFixed(1);
        if (parseFloat(finalRating) > highestRating) {
          highestRating = parseFloat(finalRating);
          mvp = { ...track, finalRating };
        }
      }

      const mvpText = mvp 
        ? `⭐ **MVP:** ${mvp.name} [${mvp.pos}] (${mvp.teamKey === "home" ? homeUser.username : awayUser.username})\n⭐ **Rating:** \`${mvp.finalRating}\` | ⚽ Goals: \`${mvp.goals}\` | 🅰️ Assists: \`${mvp.assists}\` | 🧤 Saves: \`${mvp.saves}\``
        : "⭐ **MVP:** N/A";

      const statsDescription = 
        `${mvpText}`;

      return new EmbedBuilder()
        .setTitle(`📈 Match Summary & Stats`)
        .setColor("#2B2D31")
        .setDescription(statsDescription);
    };

    try {
      for (let min = 1; min <= 90; min++) {
        while (allEvents.length > 0 && allEvents[0].minute === min) {
          const event = allEvents.shift();
          const isFirstHalf = event.minute <= 45;

          if (event.team === "home") {
            if (event.type === "goal") currentHomeGoals++;
            if (isFirstHalf) homeHtEvents.push(event.text);
            else homeFtEvents.push(event.text);
          } else {
            if (event.type === "goal") currentAwayGoals++;
            if (isFirstHalf) awayHtEvents.push(event.text);
            else awayFtEvents.push(event.text);
          }
        }

        if (min === 45) {
          await interaction.editReply({
            embeds: [buildEmbed("45'", "Halftime")],
          });
          await sleep(4000);
          continue;
        }

        if (min === 90) {
          giveMatchReward();
          // Al terminar el partido se envía el embed del partido junto con el Embed de Estadísticas y MVP
          await interaction.editReply({
            embeds: [buildEmbed("90'", "Final", true), buildStatsEmbed()],
          });
          break;
        }

        await interaction.editReply({
          embeds: [buildEmbed(`${min}'`, `Live (${min}')`)],
        });

        await sleep(500);
      }
    } catch (err) {
      console.error("Error during match simulation:", err);
    } finally {
      playersInMatch.delete(homeUser.id);
      playersInMatch.delete(awayUser.id);
    }
}

  if (interaction.commandName === "sell") {
    try {
      await interaction.deferReply({ flags: 64 });

      const userId = interaction.user.id;
      const playerNameInput = interaction.options.getString("player").trim();
      const monedaIcon = "<:moneda:1545283928515022909>";

      const item = db
        .prepare(
          `
                SELECT inventory.id as inventory_id, cards.* 
                FROM inventory 
                JOIN cards ON inventory.card_id = cards.card_id 
                WHERE inventory.user_id = ? AND LOWER(cards.name) = LOWER(?)
                LIMIT 1
            `
        )
        .get(userId, playerNameInput);

      if (!item) {
        return interaction.editReply({
          content: `❌ You do not own any card named \`${playerNameInput}\` in your inventory.`,
        });
      }

      let user = db
        .prepare("SELECT * FROM users WHERE user_id = ?")
        .get(userId);
      if (!user) {
        db.prepare(
          "INSERT INTO users (user_id, coins, last_claim) VALUES (?, ?, ?)"
        ).run(userId, 0, 0);
      }

      db.prepare("DELETE FROM inventory WHERE id = ?").run(item.inventory_id);

      db.prepare("UPDATE users SET coins = coins + ? WHERE user_id = ?").run(
        item.price,
        userId
      );

      const squad = db
        .prepare("SELECT * FROM squads WHERE user_id = ?")
        .get(userId);
      if (squad) {
        const positions = [
          "gk_id",
          "lb_id",
          "rb_id",
          "cm_id",
          "lf_id",
          "cf_id",
          "rf_id",
        ];
        positions.forEach((pos) => {
          if (squad[pos] === item.card_id) {
            const remainingCopy = db
              .prepare(
                "SELECT * FROM inventory WHERE user_id = ? AND card_id = ?"
              )
              .get(userId, item.card_id);
            if (!remainingCopy) {
              db.prepare(
                `UPDATE squads SET ${pos} = NULL WHERE user_id = ?`
              ).run(userId);
            }
          }
        });
      }

      const embed = new EmbedBuilder()
        .setTitle(`💰 Card Sold Successfully!`)
        .setColor("#2ECC71")
        .setDescription(
          `You have sold \`${item.name}\` for its market value.`
        )
        .addFields(
          { name: "Player", value: `\`${item.name}\``, inline: true },
          { name: "Position", value: `\`${item.pos}\``, inline: true },
          { name: "OVR", value: `\`${item.overall}\``, inline: true },
          {
            name: "Sell Price",
            value: `${monedaIcon} \`${formatPrice(item.price)}\``,
            inline: true,
          }
        )
        .setFooter({ text: `Sold by ${interaction.user.username}` });

      const files = [];
      const cardImgSrc = item.image_url || item.image;
      if (cardImgSrc) {
        try {
          if (cardImgSrc.startsWith("http")) {
            embed.setImage(encodeURI(cardImgSrc));
          } else {
            const imagePath = path.join(__dirname, "assets", path.basename(cardImgSrc));
            if (fs.existsSync(imagePath)) {
              const attachment = new AttachmentBuilder(imagePath, {
                name: path.basename(cardImgSrc),
              });
              files.push(attachment);
              embed.setImage(`attachment://${path.basename(cardImgSrc)}`);
            }
          }
        } catch (err) {
          console.error(`❌ Error rendering image in /sell (${item.name}):`, err);
        }
      }

      await interaction.editReply({ embeds: [embed], files: files });
    } catch (error) {
      console.error("Error in /sell:", error);
      const errorMsg = "❌ A database error occurred while trying to sell the card.";
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: errorMsg }).catch(console.error);
      } else {
        await interaction.reply({ content: errorMsg, flags: 64 }).catch(console.error);
      }
    }
  }

  if (interaction.commandName === "remove") {
    try {
      const userId = interaction.user.id;
      const playerNameInput = interaction.options.getString("player").trim();

      const squad = db
        .prepare("SELECT * FROM squads WHERE user_id = ?")
        .get(userId);
      if (!squad) {
        return interaction.reply({
          content: "❌ You don't have a squad created yet.",
          flags: 64,
        });
      }

      const positions = [
        "gk_id",
        "lb_id",
        "rb_id",
        "cm_id",
        "lf_id",
        "cf_id",
        "rf_id",
      ];
      let targetPosition = null;
      let playerFound = null;

      for (const pos of positions) {
        if (squad[pos]) {
          const card = db
            .prepare(
              "SELECT * FROM cards WHERE card_id = ? AND LOWER(name) = LOWER(?)"
            )
            .get(squad[pos], playerNameInput);
          if (card) {
            targetPosition = pos;
            playerFound = card;
            break;
          }
        }
      }

      if (!playerFound) {
        return interaction.reply({
          content: `❌ \`${playerNameInput}\` is not currently in your starting lineup.`,
          flags: 64,
        });
      }

      db.prepare(
        `UPDATE squads SET ${targetPosition} = NULL WHERE user_id = ?`
      ).run(userId);

      return interaction.reply({
        content: `✅ \`${playerFound.name}\` [\`${playerFound.pos}\`] has been removed from your starting lineup.`,
      });
    } catch (error) {
      console.error("Error in /remove:", error);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "❌ An error occurred while trying to remove the player.",
          flags: 64,
        });
      }
    }
  }

  if (interaction.commandName === "shop") {
    try {
      const userId = interaction.user.id;
      const buyInput = interaction.options.getString("buy");

      const coinIcon = "<:moneda:1545283928515022909>";
      const timerIcon = "⌛";
      const store = "<:tienda:1545274823201132575>";

      let user = db.prepare("SELECT * FROM users WHERE user_id = ?").get(userId);
      if (!user) {
        db.prepare("INSERT INTO users (user_id, coins, last_claim) VALUES (?, ?, ?)").run(userId, 0, 0);
        user = { user_id: userId, coins: 0, last_claim: 0 };
      }

      const stockList = getShopStock();

      if (buyInput) {
        const query = buyInput.trim().toLowerCase();

        const selectedPack = stockList.find(
          (p) => p.id.toLowerCase() === query || p.name.toLowerCase().includes(query)
        );

        if (!selectedPack) {
          return interaction.reply({
            content: `❌ \`${buyInput}\` is not available. Options: ${stockList.map((p) => `\`${p.id}\``).join(", ")}.`,
            flags: 64,
          });
        }

        const result = buyPackTx(userId, selectedPack);

        if (result.error === "soldout") {
          return interaction.reply({
            content: `❌ **${selectedPack.name}** is sold out. The shop restocks <t:${Math.floor(((currentRotation() + 1) * SHOP_ROTATION_MS) / 1000)}:R>.`,
            flags: 64,
          });
        }
        if (result.error === "coins") {
          return interaction.reply({
            content: `❌ Not enough coins. **${selectedPack.name}** costs ${coinIcon} \`${formatPrice(selectedPack.price)}\` and you have ${coinIcon} \`${formatPrice(result.coins)}\`.`,
            flags: 64,
          });
        }
        if (result.error === "nocards") {
          return interaction.reply({
            content: `❌ No cards registered in the database for the range [${selectedPack.minOvr} - ${selectedPack.maxOvr} OVR].`,
            flags: 64,
          });
        }

        const obtainedCard = result.card;

        const cardEmbed = new EmbedBuilder()
          .setTitle(`🎉 You opened a ${selectedPack.name}!`)
          .setDescription(
            `You pulled: **${obtainedCard.name}**!\n\n` +
            `**Position:** \`${obtainedCard.pos}\`\n` +
            `**Overall (OVR):** \`${obtainedCard.overall}\`\n` +
            `**Category:** ${getCategoryStars(obtainedCard.category)}\n` +
            `**Market Value:** ${coinIcon} \`${formatPrice(obtainedCard.price)}\`\n\n` +
            `${coinIcon} **Balance:** \`${formatPrice(result.coinsLeft)}\` · 📦 **${selectedPack.name} left:** \`${result.stockLeft}\``
          )
          .setColor("#2B2D31");

        const replyPayload = { embeds: [cardEmbed] };
        const cardImage = obtainedCard.image_url || obtainedCard.image;

        if (cardImage) {
          try {
            if (cardImage.startsWith("http")) {
              cardEmbed.setImage(encodeURI(cardImage));
            } else {
              const imagePath = path.join(__dirname, "assets", path.basename(cardImage));
              if (fs.existsSync(imagePath)) {
                cardEmbed.setImage(`attachment://${path.basename(cardImage)}`);
                replyPayload.files = [{ attachment: imagePath, name: path.basename(cardImage) }];
              }
            }
          } catch (err) {
            console.error(`❌ Error rendering shop card image (${obtainedCard.name}):`, err);
          }
        }

        return interaction.reply(replyPayload);
      }

      const nextHourUnix = Math.floor(((currentRotation() + 1) * SHOP_ROTATION_MS) / 1000);

      let descriptionText =
        `Welcome to the RLS Shop\n` +
        `Purchase packs by typing: \`/shop buy: <pack_id>\`\n\n` +
        `${timerIcon} **Resets in:** <t:${nextHourUnix}:R>\n` +
        `${coinIcon} **Balance:** \`${formatPrice(user.coins)}\`\n\n` +
        `**Item List**\n`;

      stockList.forEach((pack) => {
        const stockText = pack.stock > 0 ? `📦 Stock: \`${pack.stock}\`` : "❌ **SOLD OUT**";
        descriptionText +=
          `${pack.icon} **${pack.name}** [\`${pack.minOvr} - ${pack.maxOvr} OVR\`] - **${formatPrice(pack.price)}** ${coinIcon}\n` +
          `> ${pack.description} · ${stockText}\n\n`;
      });

      const embed = new EmbedBuilder()
        .setTitle(`${store} RLS Bot Shop`)
        .setColor("#2B2D31")
        .setDescription(descriptionText);

      return await interaction.reply({ embeds: [embed] });
    } catch (error) {
      console.error("Error in /shop:", error);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "❌ An error occurred while opening the shop.",
          flags: 64,
        });
      }
    }
  }

  if (interaction.commandName === "profile") {
    try {
      const userId = interaction.user.id;
      const monedaIcon = "<:moneda:1545283928515022909>";

      let user = db
        .prepare("SELECT * FROM users WHERE user_id = ?")
        .get(userId);
      const coins = user ? user.coins || 0 : 0;

      const totalInventory = db
        .prepare("SELECT COUNT(*) as count FROM inventory WHERE user_id = ?")
        .get(userId).count;

      const clubValueRow = db
        .prepare(
          `
                SELECT SUM(cards.price) as total_value 
                FROM inventory 
                JOIN cards ON inventory.card_id = cards.card_id 
                WHERE inventory.user_id = ?
            `
        )
        .get(userId);

      const clubValue = clubValueRow.total_value || 0;

      const embed = new EmbedBuilder()
        .setTitle(`👤 Manager Profile - ${interaction.user.username}`)
        .setColor("#3498DB")
        .setThumbnail(interaction.user.displayAvatarURL())
        .addFields(
          {
            name: `${monedaIcon} Coins`,
            value: `\`${formatPrice(coins)}\``,
            inline: true,
          },
          {
            name: "🎒 Club Players",
            value: `\`${totalInventory}\` cards`,
            inline: true,
          },
          {
            name: "💼 Club Value",
            value: `${monedaIcon} \`${formatPrice(clubValue)}\``,
            inline: false,
          }
        )
        .setFooter({ text: "RLS Guru System" });

      await interaction.reply({ embeds: [embed] });
    } catch (error) {
      console.error("Error in /profile:", error);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "❌ An error occurred loading your profile.",
          flags: 64,
        });
      }
    }
  }

  if (interaction.commandName === "fuse") {
    try {
      await interaction.deferReply();

      const userId = interaction.user.id;
      const playerNameInput = interaction.options.getString("player").trim();
      const monedaIcon = "<:moneda:1545283928515022909>";

      const userCopies = db
        .prepare(
          `
          SELECT inventory.id as inventory_id, cards.* 
          FROM inventory 
          JOIN cards ON inventory.card_id = cards.card_id 
          WHERE inventory.user_id = ? AND LOWER(cards.name) = LOWER(?)
          `
        )
        .all(userId, playerNameInput);

      if (!userCopies || userCopies.length < 3) {
        const currentAmount = userCopies ? userCopies.length : 0;
        return interaction.editReply({
          content: `❌ You need at least **3 copies** of \`${playerNameInput}\` to perform a fusion. You currently own **${currentAmount}**.`,
        });
      }

      const baseCard = userCopies[0];

      // la carta nueva sale entre +1 y +6 de media; si no hay, la siguiente media que exista
      let targetCards = db
        .prepare("SELECT * FROM cards WHERE overall > ? AND overall <= ? ORDER BY overall ASC")
        .all(baseCard.overall, baseCard.overall + 6);
      if (!targetCards || targetCards.length === 0) {
        targetCards = db
          .prepare("SELECT * FROM cards WHERE overall = (SELECT MIN(overall) FROM cards WHERE overall > ?)")
          .all(baseCard.overall);
      }

      if (!targetCards || targetCards.length === 0) {
        targetCards = db
          .prepare("SELECT * FROM cards WHERE overall = (SELECT MAX(overall) FROM cards)")
          .all();
      }

      const newCard = targetCards[Math.floor(Math.random() * targetCards.length)];

      const deleteStmt = db.prepare("DELETE FROM inventory WHERE id = ?");
      const copiesToDelete = userCopies.slice(0, 3);
      
      for (const copy of copiesToDelete) {
        deleteStmt.run(copy.inventory_id);
      }

      db.prepare("INSERT INTO inventory (user_id, card_id) VALUES (?, ?)").run(
        userId,
        newCard.card_id
      );

      const packIcon = getPackIconByOvr(newCard.overall);
      const categoryStarsDisplay = getCategoryStars(newCard.category);

      const embed = new EmbedBuilder()
        .setTitle(`⚡ Fusion Successful! You obtained ${newCard.name}! ${packIcon}`)
        .setColor("#9B59B6")
        .setDescription(`You sacrificed 3x **${baseCard.name}** (${baseCard.overall} OVR) to forge a higher tier card!`)
        .addFields(
          { name: "POS", value: `\`${newCard.pos}\``, inline: true },
          { name: "OVR", value: `\`${newCard.overall}\``, inline: true },
          { name: "Rarity", value: `\`${newCard.rarity ? newCard.rarity.toUpperCase() : "N/A"}\``, inline: true },
          { name: "Category", value: `${categoryStarsDisplay}`, inline: true },
          {
            name: "Market Value",
            value: `${monedaIcon} \`${formatPrice(newCard.price)}\``,
            inline: false,
          }
        );

      const files = [];
      const cardImage = newCard.image_url || newCard.image;
      if (cardImage) {
        try {
          if (cardImage.startsWith("http")) {
            embed.setImage(encodeURI(cardImage));
          } else {
            const imagePath = path.join(__dirname, "assets", path.basename(cardImage));
            if (fs.existsSync(imagePath)) {
              const attachment = new AttachmentBuilder(imagePath, { name: path.basename(cardImage) });
              files.push(attachment);
              embed.setImage(`attachment://${path.basename(cardImage)}`);
            }
          }
        } catch (err) {
          console.error(`❌ Error rendering fusion card image (${newCard.name}):`, err);
        }
      }

      await interaction.editReply({ embeds: [embed], files });
    } catch (error) {
      console.error("Error in /fuse:", error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({
          content: "❌ An error occurred while fusing the cards.",
        });
      } else {
        await interaction.reply({
          content: "❌ An error occurred while fusing the cards.",
          flags: 64,
        });
      }
    }
  }
});

client.login(process.env.DISCORD_TOKEN);