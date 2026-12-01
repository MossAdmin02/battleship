// สถานะและกติกาของเกมหนึ่งห้อง ไม่มี timer หรือเครือข่ายในไฟล์นี้ (ดู index.js)
const crypto = require('crypto');
const Rules = require('../public/shared');
const Bot = require('./bot');

const CONFIG = { ...Rules.LIMITS, logSize: 60 };

class GameError extends Error {}

function fail(message) {
  throw new GameError(message);
}

class Game {
  constructor(code, { now = Date.now, random = Math.random } = {}) {
    this.code = code;
    this.now = now;
    this.random = random;
    this.players = [];
    this.hostId = null;
    this.settings = { ...Rules.DEFAULT_SETTINGS };
    this.seq = 0;
    this.nextId = 1;
    this.kicked = new Set(); // token ของคนที่ถูกนำออก จะได้ไม่พากลับเข้าห้องเองอัตโนมัติ
    this.resetRound();
    this.phase = 'lobby';
  }

  resetRound() {
    this.round = 0;
    this.deadline = null;
    this.turns = [];
    this.order = []; // ลำดับผู้ยิงของรอบที่กำลังเปิดคำสั่ง
    this.starterId = null; // คนเริ่มของรอบนี้ (ใช้กับการหมุนเวียน)
    this.submitCount = 0; // จำนวนคนที่กดส่งแล้วในรอบนี้
    this.current = null;
    this.idleRounds = 0;
    this.winnerIds = [];
    this.winReason = null;
    this.log = [];
    this.lastEvent = null;
  }

  // ---------- ผู้เล่น ----------

  player(id) {
    return this.players.find((p) => p.id === id) || fail('ไม่พบผู้เล่นในห้องนี้');
  }

  findByToken(token) {
    if (!token) return null; // บอทไม่มี token
    return this.players.find((p) => !p.left && p.token === token) || null;
  }

  requireSeat() {
    if (this.phase !== 'lobby') fail('ห้องนี้เริ่มเกมไปแล้ว');
    if (this.players.length >= CONFIG.maxPlayers) fail(`ห้องเต็มแล้ว (สูงสุด ${CONFIG.maxPlayers} คน)`);
  }

  nameTaken(name) {
    return this.players.some((p) => p.name === name);
  }

  seat(fields) {
    // awaySince = หลุดตั้งแต่เมื่อไร, overdue = หลุดนานจนต้องถามหัวห้อง (คงไว้ข้ามเกมได้)
    const player = { id: this.nextId++, connected: true, left: false, awaySince: null, overdue: false, ...fields, ...this.freshState() };
    this.players.push(player);
    return player;
  }

  addPlayer(rawName) {
    this.requireSeat();
    const base = String(rawName ?? '').replace(/\s+/g, ' ').trim().slice(0, 16);
    if (!base) fail('กรุณาใส่ชื่อ');
    let name = base;
    for (let n = 2; this.nameTaken(name); n++) name = `${base} (${n})`;

    const player = this.seat({ name, token: crypto.randomBytes(16).toString('hex'), isBot: false, level: null });
    if (this.hostId === null) this.hostId = player.id;
    return player;
  }

  // ---------- บอท ----------

  addBot(hostId, level) {
    this.requireHost(hostId);
    this.requireSeat();
    if (!Bot.LEVELS.includes(level)) fail('ระดับบอทไม่ถูกต้อง');
    let n = 1;
    while (this.nameTaken(`บอท ${n}`)) n++;
    return this.seat({ name: `บอท ${n}`, token: null, isBot: true, level });
  }

  /** หัวห้องนำบอท หรือคนที่หลุดอยู่ ออกจากห้องรอ (คนที่ออนไลน์อยู่นำออกไม่ได้) */
  removeBot(hostId, botId) {
    this.requireHost(hostId);
    if (this.phase !== 'lobby') fail('นำบอทออกได้เฉพาะในห้องรอ');
    if (!this.players.some((p) => p.id === botId && (p.isBot || !p.connected))) fail('ไม่พบบอทตัวนี้');
    this.kick(botId);
  }

  // ---------- ผู้เล่นที่หลุด ----------

  /** คนที่ตัดสินใจเรื่องผู้เล่นหลุด: หัวห้อง ถ้าหัวห้องหลุดเป็นคนถัดไปตามที่นั่งที่ยังออนไลน์ */
  decider() {
    const from = Math.max(0, this.players.findIndex((p) => p.id === this.hostId));
    for (let step = 0; step < this.players.length; step++) {
      const player = this.players[(from + step) % this.players.length];
      if (!player.isBot && !player.left && player.connected) return player.id;
    }
    return null;
  }

  /** หลุดครบเวลาแล้ว รอคนตัดสินใจว่าจะเตะออกไหม */
  markOverdue(id) {
    const player = this.players.find((p) => p.id === id);
    if (player && !player.isBot && !player.left && !player.connected) player.overdue = true;
  }

  /** คำตอบว่าจะเตะคนที่หลุดนานออกไหม ถ้าไม่เตะ เซิร์ฟเวอร์จะนับเวลาใหม่อีกรอบ */
  resolveAbsent(byId, targetId, kick) {
    if (byId !== this.decider()) fail('เฉพาะหัวห้องเท่านั้น');
    const target = this.players.find((p) => p.id === targetId);
    if (!target || !target.overdue) fail('ผู้เล่นคนนี้กลับมาแล้ว หรือมีคำตอบไปแล้ว');
    if (typeof kick !== 'boolean') fail('คำตอบไม่ถูกต้อง');
    target.overdue = false;
    if (kick) this.kick(targetId);
  }

  kick(id) {
    const player = this.player(id);
    if (player.token) this.kicked.add(player.token);
    this.removePlayer(id, true);
  }

  wasKicked(token) {
    return this.kicked.has(token);
  }

  /** บอทที่ยังไม่ได้ส่งคำสั่งในรอบนี้ */
  pendingBots() {
    if (this.phase !== 'command') return [];
    return this.players.filter((p) => p.isBot && p.alive && !p.submitted);
  }

  botAct(id) {
    const bot = this.player(id);
    if (!bot.isBot) fail('ผู้เล่นนี้ไม่ใช่บอท');
    const refuge = Bot.decideEscape(this.view(id), bot.level, this.random);
    if (refuge !== null) {
      this.escape(id, refuge);
      if (bot.submitted) return; // กระสุนหมดจากการสละยาน ระบบส่งคำสั่งว่างให้แล้ว
    }
    const item = Bot.decideItem(this.view(id), bot.level, this.random);
    if (item) {
      this.useItem(id, item.type, item);
      if (bot.submitted) return; // กระสุนหมดจากการซื้อไอเทม
    }
    this.submit(id, Bot.decideShots(this.view(id), bot.level, this.random));
  }

  hasHumans() {
    return this.players.some((p) => !p.isBot && !p.left);
  }

  /** คนจริงที่ยังไม่ได้ส่งคำสั่งในรอบนี้ */
  pendingHumans() {
    if (this.phase !== 'command') return [];
    return this.players.filter((p) => !p.isBot && p.alive && !p.submitted);
  }

  freshState() {
    return {
      ships: [], ready: false, bullets: 0, shots: {}, alive: true, draft: [], command: [], submitted: false,
      submitRank: null, escapedRound: null,
      score: 0, // ยิงโดนช่องละ 1 คะแนน
      item: null, // ไอเทมที่ซื้อในรอบนี้ {type, target?, cell?}
      usedUp: [], // ไอเทมแบบเกมละครั้งที่ใช้ไปแล้ว
      scans: [], // ผลเรดาร์ของผู้เล่นคนนี้ เห็นคนเดียว
    };
  }

  setConnected(id, connected) {
    const player = this.player(id);
    if (connected) Object.assign(player, { awaySince: null, overdue: false });
    else if (player.connected) player.awaySince = this.now();
    player.connected = connected;
  }

  /** ย้ายหัวห้องให้คนที่ยังออนไลน์ ถ้าหัวห้องปัจจุบันไม่อยู่แล้ว */
  ensureHost() {
    const host = this.players.find((p) => p.id === this.hostId);
    if (host && !host.left && host.connected) return;
    const present = this.players.filter((p) => !p.left && !p.isBot);
    this.hostId = this.decider() ?? present[0]?.id ?? null;
  }

  /** ผู้เล่นออกจากห้อง (ใช้ได้ทุกช่วงของเกม) kicked = ถูกหัวห้องนำออก */
  removePlayer(id, kicked = false) {
    const player = this.players.find((p) => p.id === id);
    if (!player || player.left) return;

    if (this.phase === 'lobby' || this.phase === 'placing') {
      this.players = this.players.filter((p) => p !== player);
      this.ensureHost();
      if (this.phase === 'placing') {
        if (this.players.length < CONFIG.minPlayers) this.toLobby();
        else this.maybeBeginBattle();
      }
      return;
    }

    // ระหว่างเกม: เก็บกระดานไว้ให้คนอื่นเห็น แต่ถือว่าตกรอบ
    const wasAlive = player.alive;
    player.left = true;
    player.connected = false;
    player.overdue = false;
    this.ensureHost();
    if (this.phase === 'over') return;

    player.alive = false;
    player.bullets = 0;
    this.turns = this.turns.filter((t) => t.shooterId !== id);
    if (this.current) {
      if (this.current.shooterId === id) this.current = null;
      else this.current.pending = this.current.pending.filter((s) => s.target !== id);
    }
    if (wasAlive) this.emit({ type: 'left', playerId: id, ...(kicked && { kicked }) });
    if (this.checkLastStanding()) return;
    if (this.phase === 'command') this.maybeReveal();
  }

  // ---------- ห้องรอ ----------

  requireHost(id) {
    if (id !== this.hostId) fail('เฉพาะหัวห้องเท่านั้น');
  }

  updateSettings(id, settings = {}) {
    this.requireHost(id);
    if (this.phase !== 'lobby') fail('เปลี่ยนการตั้งค่าได้เฉพาะในห้องรอ');
    const { startBullets, commandSeconds, autoBullet, turnOrder, shipEscape } = settings || {};
    if (startBullets !== undefined) {
      if (!Number.isInteger(startBullets) || startBullets < CONFIG.minStartBullets || startBullets > CONFIG.maxStartBullets) {
        fail('จำนวนกระสุนไม่ถูกต้อง');
      }
      this.settings.startBullets = startBullets;
    }
    if (commandSeconds !== undefined) {
      if (!CONFIG.commandSeconds.includes(commandSeconds)) fail('เวลาไม่ถูกต้อง');
      this.settings.commandSeconds = commandSeconds;
    }
    if (autoBullet !== undefined) {
      if (typeof autoBullet !== 'boolean') fail('การตั้งค่าเพิ่มกระสุนไม่ถูกต้อง');
      this.settings.autoBullet = autoBullet;
    }
    if (turnOrder !== undefined) {
      if (!CONFIG.turnOrders.includes(turnOrder)) fail('ลำดับการยิงไม่ถูกต้อง');
      this.settings.turnOrder = turnOrder;
    }
    if (shipEscape !== undefined) {
      if (typeof shipEscape !== 'boolean') fail('การตั้งค่าสละยานไม่ถูกต้อง');
      this.settings.shipEscape = shipEscape;
    }
    for (const { setting } of Object.values(Rules.ITEMS)) {
      const value = settings?.[setting];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') fail('การตั้งค่าไอเทมไม่ถูกต้อง');
      this.settings[setting] = value;
    }
  }

  start(id) {
    this.requireHost(id);
    if (this.phase !== 'lobby') fail('เกมเริ่มไปแล้ว');
    if (this.players.length < CONFIG.minPlayers) fail(`ต้องมีผู้เล่นอย่างน้อย ${CONFIG.minPlayers} คน`);
    this.resetRound();
    for (const p of this.players) {
      Object.assign(p, this.freshState(), { bullets: this.settings.startBullets });
      if (p.isBot) Object.assign(p, { ships: Rules.randomFleet(this.random), ready: true });
    }
    this.phase = 'placing';
    this.deadline = this.now() + CONFIG.placingSeconds * 1000;
  }

  toLobby() {
    this.resetRound();
    for (const p of this.players) Object.assign(p, this.freshState());
    this.phase = 'lobby';
  }

  rematch(id) {
    this.requireHost(id);
    if (this.phase !== 'over') fail('เกมยังไม่จบ');
    // คนที่หลุดอยู่ยังเก็บที่นั่งไว้ ถ้าหลุดนานเกินกำหนดในห้องรอจึงถูกนำออก
    this.players = this.players.filter((p) => !p.left);
    this.ensureHost();
    this.toLobby();
  }

  // ---------- วางเรือ ----------

  placeShips(id, ships) {
    if (this.phase !== 'placing') fail('ไม่ใช่ช่วงวางเรือ');
    const player = this.player(id);
    if (!Rules.isValidFleet(ships)) fail('ตำแหน่งเรือไม่ถูกต้อง');
    player.ships = ships.map(({ size, r, c, dir }) => ({ size, r, c, dir }));
    player.ready = true;
    this.maybeBeginBattle();
  }

  unready(id) {
    if (this.phase !== 'placing') fail('ไม่ใช่ช่วงวางเรือ');
    this.player(id).ready = false;
  }

  /** หมดเวลาวางเรือ: คนที่ยังไม่กดพร้อมจะถูกสุ่มวางให้ */
  autoPlace() {
    if (this.phase !== 'placing') return;
    for (const p of this.players) {
      if (!p.ready) {
        p.ships = Rules.randomFleet(this.random);
        p.ready = true;
      }
    }
    this.maybeBeginBattle();
  }

  maybeBeginBattle() {
    if (this.phase === 'placing' && this.players.every((p) => p.ready)) this.startCommand();
  }

  // ---------- เขียนคำสั่งยิง ----------

  startCommand() {
    const alive = this.players.filter((p) => p.alive);
    const refill = this.settings.autoBullet && this.round > 0; // รอบแรกใช้กระสุนเริ่มต้น
    if (refill) for (const p of alive) p.bullets += 1;
    if (alive.every((p) => p.bullets === 0)) return this.endByShipCells('ammo');
    this.round += 1;
    this.phase = 'command';
    this.turns = [];
    this.current = null;
    this.deadline = this.now() + this.settings.commandSeconds * 1000;
    this.starterId = this.nextStarter().id;
    this.submitCount = 0;
    for (const p of this.players) {
      p.draft = [];
      p.command = [];
      p.submitRank = null;
      p.item = null;
      p.submitted = !p.alive || p.bullets === 0;
    }
    this.emit({ type: 'round', round: this.round, refill });
  }

  /** คนเริ่มของรอบใหม่: คนที่ยังรอดคนถัดไปตามที่นั่ง จะได้ไม่มีใครเริ่มก่อนสองรอบติดเพราะมีคนตกรอบ */
  nextStarter() {
    const from = this.players.findIndex((p) => p.id === this.starterId); // รอบแรกได้ -1
    for (let step = 1; step <= this.players.length; step++) {
      const player = this.players[(from + step) % this.players.length];
      if (player.alive) return player;
    }
    return this.players[0];
  }

  checkShots(player, shots) {
    if (this.phase !== 'command') fail('ไม่ใช่ช่วงสั่งยิง');
    if (!player.alive) fail('คุณตกรอบแล้ว');
    if (player.submitted) fail('ส่งคำสั่งไปแล้ว');
    if (!Array.isArray(shots)) fail('คำสั่งยิงไม่ถูกต้อง');
    if (shots.length > player.bullets) fail('กระสุนไม่พอ');
    const seen = new Set();
    return shots.map((shot) => {
      const { target, cell } = shot || {};
      const victim = this.players.find((p) => p.id === target);
      if (!victim || !victim.alive || victim === player) fail('เป้าหมายไม่ถูกต้อง');
      if (!Number.isInteger(cell) || cell < 0 || cell >= Rules.SIZE * Rules.SIZE) fail('ช่องยิงไม่ถูกต้อง');
      if (victim.shots[cell]) fail('ช่องนี้ถูกยิงไปแล้ว');
      const key = `${target}:${cell}`;
      if (player.item?.type === 'nuke' && player.item.target === target && player.item.cell === cell) {
        fail('ช่องนี้เล็งกระสุนทำลายล้างไว้แล้ว');
      }
      if (seen.has(key)) fail('เลือกช่องซ้ำ');
      seen.add(key);
      return { target, cell };
    });
  }

  /**
   * สละยาน: ช่องที่ยังไม่โดนของยานใหญ่แตกตัวเป็นยานเล็กหนีไปช่องใหม่ มีผลทันทีก่อนเปิดคำสั่งรอบนี้
   * คนอื่นยังไม่รู้จนกว่าจะเริ่มเปิดคำสั่ง คนที่ส่งคำสั่งช้าจะได้ไม่ได้เปรียบ
   */
  escape(id, cell) {
    if (this.phase !== 'command') fail('สละยานได้เฉพาะช่วงวางคำสั่ง');
    if (!this.settings.shipEscape) fail('ห้องนี้ไม่ได้เปิดลูกเล่นสละยาน');
    const player = this.player(id);
    if (!player.alive || player.submitted) fail('ส่งคำสั่งหรือตกรอบแล้ว สละยานไม่ได้');
    const ship = Rules.escapableShip(player.ships, player.shots);
    if (!ship) fail('ยานใหญ่ต้องโดน 2 ช่องก่อน');
    if (player.bullets < CONFIG.escapeCost) fail(`ต้องมีกระสุนอย่างน้อย ${CONFIG.escapeCost} นัด`);
    if (!Rules.escapeTargets(player.ships, player.shots).includes(cell)) fail('หนีไปช่องนี้ไม่ได้');

    ship.gone = Rules.cellsOf(ship).find((c) => player.shots[c] !== 'hit');
    player.ships.push({ size: 1, r: Math.floor(cell / Rules.SIZE), c: cell % Rules.SIZE, dir: 'h' });
    player.bullets -= CONFIG.escapeCost; // กระสุนที่จ่ายหายไปจากเกม
    player.draft = player.draft.slice(0, player.bullets);
    player.escapedRound = this.round;
    if (player.bullets === 0) this.submit(id, []);
  }

  /**
   * ซื้อไอเทมด้วยกระสุนแล้วใช้ในรอบนี้ ซื้อแล้วคืนไม่ได้ และคนอื่นยังไม่รู้จนกว่าจะเปิดคำสั่ง
   * เรดาร์รู้ผลทันที โล่และกระสุนทำลายล้างมีผลตอนเปิดคำสั่ง
   */
  useItem(id, type, { target, cell } = {}) {
    if (this.phase !== 'command') fail('ใช้ไอเทมได้เฉพาะช่วงวางคำสั่ง');
    if (!Object.hasOwn(Rules.ITEMS, type)) fail('ไม่รู้จักไอเทมนี้');
    const { setting, cost, once } = Rules.ITEMS[type];
    if (!this.settings[setting]) fail('ห้องนี้ไม่ได้เปิดไอเทมนี้');
    const player = this.player(id);
    if (!player.alive || player.submitted) fail('ส่งคำสั่งหรือตกรอบแล้ว ใช้ไอเทมไม่ได้');
    if (player.usedUp.includes(type)) fail('ไอเทมนี้ใช้ได้เกมละ 1 ครั้ง คุณใช้ไปแล้ว');
    if (player.item) fail('ใช้ไอเทมได้รอบละ 1 ชิ้น');
    if (player.bullets < cost) fail(`ต้องมีกระสุนอย่างน้อย ${cost} นัด`);

    const item = { type };
    if (type !== 'shield') {
      const victim = this.players.find((p) => p.id === target);
      if (!victim || !victim.alive || victim === player) fail('เป้าหมายไม่ถูกต้อง');
      if (!Number.isInteger(cell) || cell < 0 || cell >= Rules.SIZE * Rules.SIZE) fail('ช่องไม่ถูกต้อง');
      item.target = target;
      if (type === 'nuke') {
        if (victim.shots[cell]) fail('ช่องนี้ถูกยิงไปแล้ว');
        item.cell = cell;
      } else {
        item.cell = Rules.radarAnchor(cell);
        // สนเฉพาะช่องที่ยังไม่ถูกยิง ช่องที่ยิงแล้วทุกคนรู้ผลอยู่แล้ว
        const cells = Rules.radarCells(item.cell).filter((c) => !victim.shots[c]);
        if (!cells.length) fail('พื้นที่นี้ถูกยิงครบแล้ว');
        const occupied = new Set(victim.ships.flatMap(Rules.liveCells));
        const found = cells.some((c) => occupied.has(c));
        player.scans.push({ target, cell: item.cell, cells, found, round: this.round });
      }
    }

    player.item = item;
    if (once) player.usedUp.push(type);
    player.bullets -= cost; // กระสุนที่จ่ายหายไปจากเกม
    player.draft = player.draft
      .filter((s) => !(type === 'nuke' && s.target === target && s.cell === cell))
      .slice(0, player.bullets);
    if (player.bullets === 0) this.submit(id, []);
  }

  /** เก็บช่องที่เลือกค้างไว้ ถ้าหมดเวลาจะใช้ชุดนี้ */
  setDraft(id, shots) {
    const player = this.player(id);
    player.draft = this.checkShots(player, shots);
  }

  submit(id, shots) {
    const player = this.player(id);
    player.command = this.checkShots(player, shots);
    player.draft = [];
    player.submitted = true;
    player.submitRank = ++this.submitCount;
    this.maybeReveal();
  }

  maybeReveal() {
    if (this.phase === 'command' && this.players.every((p) => !p.alive || p.submitted)) this.startReveal();
  }

  /** หมดเวลาสั่งยิง */
  lockCommands() {
    if (this.phase !== 'command') return;
    for (const p of this.players) {
      if (p.alive && !p.submitted) {
        // เป้าที่ออกจากห้องไประหว่างนี้ต้องตัดทิ้ง
        p.command = p.draft.filter((s) => this.players.some((v) => v.id === s.target && v.alive));
        p.draft = [];
        p.submitted = true;
      }
    }
    this.startReveal();
  }

  // ---------- เปิดคำสั่ง ----------

  startReveal() {
    this.phase = 'reveal';
    this.deadline = null;
    this.current = null;
    const first = Math.max(0, this.players.findIndex((p) => p.id === this.starterId));
    const order = [...this.players.slice(first), ...this.players.slice(0, first)];
    if (this.settings.turnOrder === 'fastest') {
      // คนที่หมดเวลา (ระบบส่งให้) ต่อท้าย โดยเรียงกันเองแบบหมุนเวียน
      const rank = (p) => p.submitRank ?? Number.MAX_SAFE_INTEGER;
      order.sort((a, b) => rank(a) - rank(b));
    }
    this.turns = order
      .filter((p) => p.alive)
      .map((p) => ({ shooterId: p.id, shots: [...p.command, ...this.nukeShots(p)] }))
      .filter((turn) => turn.shots.length > 0);
    this.order = this.turns.map((t) => t.shooterId);
    this.idleRounds = this.turns.length ? 0 : this.idleRounds + 1;
    for (const p of this.players) {
      if (p.left) continue;
      if (p.escapedRound === this.round) this.emit({ type: 'escape', playerId: p.id });
      // บอกแค่ว่าใครใช้ไอเทมอะไร ไม่บอกเป้าหมายและผลเรดาร์
      if (p.item) this.emit({ type: 'item', playerId: p.id, item: p.item.type });
    }
    this.emit(this.turns.length ? { type: 'reveal' } : { type: 'idle', count: this.idleRounds });
  }

  /** กระสุนทำลายล้างยิงเป็นนัดสุดท้ายของคนซื้อ นัดธรรมดาที่เล็งยานลำเดียวกันจะได้ไม่เสียเปล่า */
  nukeShots(player) {
    const { type, target, cell } = player.item || {};
    if (type !== 'nuke' || !this.players.some((p) => p.id === target && p.alive)) return [];
    return [{ target, cell, nuke: true }];
  }

  shielded(player) {
    return player.item?.type === 'shield';
  }

  /** เดินการเปิดคำสั่งหนึ่งจังหวะ: เปิดคำสั่งของคนถัดไป, ยิงหนึ่งนัด, ระเบิดกระดาน หรือจบรอบ */
  step() {
    if (this.phase !== 'reveal') return;
    if (this.checkLastStanding()) return; // กระดานที่เพิ่งระเบิดทำให้เหลือคนเดียว

    if (this.current && this.current.pending.length) {
      const covered = this.findCoveredBoard();
      if (covered) this.wipe(covered);
      else this.fire(this.current.shooterId, this.current.pending.shift());
      return;
    }

    this.current = null;
    while (this.turns.length) {
      const { shooterId, shots } = this.turns.shift();
      const pending = shots.filter((s) => !this.player(s.target).left);
      if (!pending.length) continue;
      this.current = { shooterId, pending };
      this.emit({ type: 'open', shooterId, count: pending.length });
      return;
    }

    if (this.idleRounds >= CONFIG.idleRoundsToEnd) this.endByShipCells('idle');
    else this.startCommand();
  }

  /**
   * กระดานที่ทุกช่องถูกยิงแล้วหรือกำลังจะถูกยิงในคำสั่งที่เปิดอยู่ แพ้แน่นอน จึงระเบิดได้เลย
   * ยกเว้นยังมีกระดานอื่นในคำสั่งนี้ที่ต้องตกรอบก่อน (ห้ามสลับลำดับการตกรอบ เพราะมีผลต่อผู้ชนะ)
   */
  findCoveredBoard() {
    const { pending } = this.current;
    const aim = (p, cell) => pending.findIndex((s) => s.target === p.id && s.cell === cell);
    // ลำดับของนัดใน pending ที่ทำให้กระดานนั้นจมครบ ถ้าชุดนี้ยังจมไม่ครบคืน Infinity
    // กระสุนทำลายล้างเป็นนัดสุดท้ายของคิวเสมอ จึงไม่ทำให้กระดานอื่นจมก่อนกระดานที่เล็งครบ
    const sinksAt = (p) => Math.max(...p.ships
      .flatMap(Rules.liveCells)
      .filter((cell) => p.shots[cell] !== 'hit')
      .map((cell) => (aim(p, cell) < 0 ? Infinity : aim(p, cell))));
    // กระดานที่มีโล่จมไม่ได้ในรอบนี้
    const targets = [...new Set(pending.map((s) => s.target))]
      .map((id) => this.player(id))
      .filter((p) => p.alive && !this.shielded(p));
    const cells = Array.from({ length: Rules.SIZE * Rules.SIZE }, (_, cell) => cell);

    return targets.find((victim) => cells.every((cell) => victim.shots[cell] || aim(victim, cell) >= 0)
      && targets.every((other) => other === victim || sinksAt(other) > sinksAt(victim))) || null;
  }

  /**
   * ระเบิดกระดาน: ยิงทุกนัดที่เล็งกระดานนี้พร้อมกัน รวมนัดของคนที่ยังไม่ถึงคิว (ซึ่งเป็นช่องซ้ำทั้งหมด)
   * ผลเรื่องกระสุนและการตกรอบเท่ากับยิงทีละนัด
   */
  wipe(victim) {
    const { shooterId, pending } = this.current;
    const gains = new Map(); // คะแนนที่แต่ละคนได้จากการระเบิดครั้งนี้
    const resolve = (id, shots) => shots.filter((shot) => {
      if (shot.target !== victim.id) return true;
      const { points } = this.resolveShot(id, shot);
      if (points) gains.set(id, (gains.get(id) || 0) + points);
      return false;
    });
    this.current.pending = resolve(shooterId, pending);
    for (const turn of this.turns) turn.shots = resolve(turn.shooterId, turn.shots);
    this.emit({
      type: 'wipe',
      shooterId,
      target: victim.id,
      count: pending.length - this.current.pending.length,
      gains: [...gains].map(([playerId, points]) => ({ playerId, points })),
    });
    // ยังไม่จบเกมทันที ให้ผู้เล่นได้เห็นระเบิดก่อน แล้ว step ถัดไปค่อยตัดสิน
  }

  fire(shooterId, shot) {
    const event = this.resolveShot(shooterId, shot);
    if (event.eliminated) event.skipped = this.skipShotsAt(shot.target);
    this.emit(event);
    if (event.eliminated) this.checkLastStanding();
  }

  /**
   * กระดานตกรอบแล้ว ข้ามนัดที่ยังรอยิงใส่กระดานนั้นทั้งหมด คืนจำนวนที่ข้าม
   * กระสุนถือว่าใช้ไปแล้ว ผลเท่ากับยิงทีละนัด (ยิงกระดานที่ตกรอบไม่โดน และกระสุนหายไป)
   */
  skipShotsAt(target) {
    let skipped = 0;
    const skip = (shooterId, shots) => {
      const kept = shots.filter((s) => s.target !== target);
      const shooter = this.player(shooterId);
      const spent = shots.filter((s) => s.target === target && !s.nuke).length; // ทำลายล้างจ่ายไปแล้ว
      shooter.bullets = Math.max(0, shooter.bullets - spent);
      skipped += shots.length - kept.length;
      return kept;
    };
    if (this.current) this.current.pending = skip(this.current.shooterId, this.current.pending);
    for (const turn of this.turns) turn.shots = skip(turn.shooterId, turn.shots);
    return skipped;
  }

  /** คิดผลของกระสุนหนึ่งนัด แล้วคืนข้อมูลเหตุการณ์ (ยังไม่ประกาศ) */
  resolveShot(shooterId, { target, cell, nuke }) {
    const shooter = this.player(shooterId);
    const victim = this.player(target);
    // กระสุนทำลายล้างจ่ายไปแล้วตอนซื้อ
    if (!nuke) shooter.bullets = Math.max(0, shooter.bullets - 1);

    const event = { type: 'shot', shooterId, target, cell, ...(nuke && { nuke: true }) };
    // โล่กันไว้: กระสุนเป็นของเจ้าของโล่ ช่องไม่ถูกทำเครื่องหมาย ยิงใหม่รอบหน้าได้
    if (this.shielded(victim)) {
      Object.assign(event, { result: 'blocked', repeat: false });
      if (victim.alive) {
        victim.bullets += 1;
        event.transferred = true;
      }
      return event;
    }

    const repeat = Boolean(victim.shots[cell]);
    const ship = victim.ships.find((s) => Rules.liveCells(s).includes(cell));
    const hit = !repeat && Boolean(ship);
    if (!repeat) victim.shots[cell] = hit ? 'hit' : 'miss';

    Object.assign(event, { result: hit ? 'hit' : 'miss', repeat });

    if (hit) {
      if (nuke) {
        const rest = Rules.liveCells(ship).filter((c) => victim.shots[c] !== 'hit');
        for (const c of rest) victim.shots[c] = 'hit';
        event.cells = [cell, ...rest]; // ช่องที่จมในนัดนี้
      }
      event.points = event.cells?.length ?? 1; // ช่องละ 1 คะแนน ทำลายล้างได้ตามจำนวนช่องที่ทำลาย
      shooter.score += event.points;
      // นัดที่โดนเรือหายไปจากเกม
      if (this.isSunk(victim, ship)) event.sunk = ship.size;
      if (victim.ships.every((s) => this.isSunk(victim, s))) {
        victim.alive = false;
        victim.bullets = 0;
        event.eliminated = true;
      }
    } else if (victim.alive) {
      // นัดที่พลาดเป็นของเจ้าของกระดานทันที
      victim.bullets += 1;
      event.transferred = true;
    }
    return event;
  }

  isSunk(player, ship) {
    return Rules.liveCells(ship).every((cell) => player.shots[cell] === 'hit');
  }

  shipCellsLeft(player) {
    return player.ships.flatMap(Rules.liveCells).filter((cell) => player.shots[cell] !== 'hit').length;
  }

  // ---------- จบเกม ----------

  checkLastStanding() {
    const alive = this.players.filter((p) => p.alive);
    if (alive.length > 1) return false;
    this.finish(alive.map((p) => p.id), 'last');
    return true;
  }

  endByShipCells(reason) {
    const alive = this.players.filter((p) => p.alive);
    const best = Math.max(...alive.map((p) => this.shipCellsLeft(p)));
    this.finish(alive.filter((p) => this.shipCellsLeft(p) === best).map((p) => p.id), reason);
  }

  finish(winnerIds, reason) {
    this.phase = 'over';
    this.deadline = null;
    this.turns = [];
    this.current = null;
    this.winnerIds = winnerIds;
    this.winReason = reason;
    this.emit({ type: 'over', winnerIds, reason });
  }

  emit(event) {
    this.lastEvent = { seq: ++this.seq, ...event };
    // เก็บชื่อไว้ในบันทึกด้วย เพื่อให้อ่านได้แม้ผู้เล่นออกไปแล้ว
    const names = Object.fromEntries(this.players.map((p) => [p.id, p.name]));
    this.log.push({ ...this.lastEvent, names });
    if (this.log.length > CONFIG.logSize) this.log.shift();
  }

  // ---------- มุมมองของผู้เล่นแต่ละคน ----------

  /**
   * ข้อมูลที่ส่งให้เบราว์เซอร์ ต้องไม่มีตำแหน่งเรือหรือคำสั่งลับของคนอื่น
   * viewerId = null คือผู้ชม เห็นเฉพาะข้อมูลที่เปิดเผยแล้ว
   */
  view(viewerId) {
    const viewer = this.players.find((p) => p.id === viewerId);
    return {
      code: this.code,
      phase: this.phase,
      you: viewerId,
      hostId: this.hostId,
      settings: { ...this.settings },
      limits: CONFIG,
      round: this.round,
      timeLeftMs: this.deadline ? Math.max(0, this.deadline - this.now()) : null,
      players: this.players.map((p) => {
        const own = p.id === viewerId;
        const showAll = own || this.phase === 'over';
        // การสละยานและไอเทมของคนอื่นในรอบนี้ยังเป็นความลับจนกว่าจะเปิดคำสั่ง
        const hidden = this.phase === 'command' && !own;
        const secret = hidden && p.escapedRound === this.round;
        const spent = (secret ? CONFIG.escapeCost : 0) + (hidden && p.item ? Rules.ITEMS[p.item.type].cost : 0);
        let item = null; // คนอื่นรู้แค่ชนิด ไม่รู้เป้าหมาย
        if (own) item = p.item;
        else if (!hidden && p.item) item = { type: p.item.type };
        return {
          id: p.id,
          name: p.name,
          isBot: p.isBot,
          level: p.level,
          connected: p.connected,
          left: p.left,
          alive: p.alive,
          bullets: p.bullets + spent,
          escaped: p.escapedRound !== null && !secret,
          score: p.score,
          item,
          ready: p.ready,
          submitted: p.submitted,
          shots: { ...p.shots },
          // ซากยานใหญ่ที่สละแล้วไม่เปิดให้คนอื่น เพราะจะบอกใบ้ว่าช่องไหนว่างลง
          ships: showAll ? p.ships : p.ships.filter((s) => s.gone === undefined && this.isSunk(p, s)),
          cellsLeft: p.ships.length ? this.shipCellsLeft(p) : null,
        };
      }),
      myShots: viewer ? (viewer.submitted ? viewer.command : viewer.draft) : [],
      myScans: viewer ? viewer.scans : [],
      myUsedUp: viewer ? viewer.usedUp : [],
      // คนที่หลุดนานจนต้องตัดสินใจ ส่งให้เฉพาะคนที่มีหน้าที่ตัดสินใจ
      askKick: viewer && viewerId === this.decider()
        ? this.players
          .filter((p) => p.overdue)
          .map((p) => ({ id: p.id, minutes: Math.max(0, Math.floor((this.now() - p.awaySince) / 60000)) }))
        : [],
      current: this.current ? { shooterId: this.current.shooterId, pending: this.current.pending.slice() } : null,
      // บอกแค่ว่าใครยิงลำดับไหน ช่องที่จะยิงของคนที่ยังไม่ถึงคิวไม่ถูกส่งไป
      reveal: this.phase === 'reveal' ? { order: this.order.slice(), waiting: this.turns.map((t) => t.shooterId) } : null,
      lastEvent: this.lastEvent,
      log: this.log,
      winnerIds: this.winnerIds,
      winReason: this.winReason,
    };
  }
}

module.exports = { Game, GameError, CONFIG };
