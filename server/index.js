const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Game, GameError } = require('./game');
const Rules = require('../public/shared');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ตัดตัวที่อ่านสับสน (I O 0 1)
const KICKED = 'คุณถูกนำออกจากห้องเพราะหลุดการเชื่อมต่อ';

const DEFAULTS = {
  // จังหวะการเปิดคำสั่ง (มิลลิวินาที)
  delays: { start: 1200, open: 1600, shot: 1600, nuke: 2600, wipe: 2800, idle: 2200 },
  botDelayMs: [600, 1600], // บอทแต่ละตัว "คิด" นานเท่าไรก่อนส่งคำสั่ง (ต่ำสุด, สูงสุด)
  botRaceMs: [8000, 25000], // โหมดส่งก่อนยิงก่อน: บอทส่งช่วงเวลาไหนของรอบ ขณะยังรอคนจริง
  hostGraceMs: 30_000, // หัวห้องหลุดนานเกินนี้ จะย้ายหัวห้องให้คนอื่น (ที่นั่งยังอยู่)
  awayAskMs: Rules.LIMITS.awayAskSeconds * 1000, // หลุดนานเกินนี้ จะถามหัวห้องว่าจะเตะออกไหม
  aliveMs: 2000, // รอหน้าต่างเดิมตอบนานเท่านี้ ก่อนถือว่าค้างหรือถูกปิดไปแล้ว
  emptyRoomMs: 10 * 60_000, // ห้องที่ไม่มีใครออนไลน์จะถูกลบ
  maxRooms: 500,
};

function createApp(options = {}) {
  const config = { ...DEFAULTS, ...options, delays: { ...DEFAULTS.delays, ...options.delays } };
  const app = express();
  app.disable('x-powered-by');
  const publicDir = path.join(__dirname, '..', 'public');
  // ภาพหน้าแรก: ถ้าวางไฟล์ภาพจริงชื่อ hero.webp/png/jpg ไว้ จะใช้แทนภาพวาดเริ่มต้น
  app.get('/img/hero', (req, res) => {
    const file = ['hero.webp', 'hero.png', 'hero.jpg', 'hero.svg']
      .map((name) => path.join(publicDir, 'img', name))
      .find((candidate) => fs.existsSync(candidate));
    if (file) res.sendFile(file);
    else res.sendStatus(404);
  });
  app.use(express.static(publicDir));
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 16 * 1024 });
  const rooms = new Map(); // code -> { game, sockets: Map<playerId, socket>, watchers: Set<socket>, timer, ... }

  function newCode() {
    let code;
    do {
      code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
    } while (rooms.has(code));
    return code;
  }

  function createRoom() {
    if (rooms.size >= config.maxRooms) throw new GameError('มีห้องเปิดอยู่มากเกินไป ลองใหม่ภายหลัง');
    const room = {
      game: new Game(newCode()),
      sockets: new Map(),
      watchers: new Set(), // ผู้ชม ไม่มีที่นั่งในเกม
      hostTimers: new Map(),
      awayTimers: new Map(),
      timer: null,
      timerKey: null,
      botTimer: null,
      botKey: null,
      botPlan: null, // เวลาส่งของบอทแต่ละตัวในโหมดส่งก่อนยิงก่อน
      emptyTimer: null,
    };
    rooms.set(room.game.code, room);
    return room;
  }

  function destroyRoom(room) {
    clearTimeout(room.timer);
    clearTimeout(room.botTimer);
    clearTimeout(room.emptyTimer);
    for (const timer of [...room.hostTimers.values(), ...room.awayTimers.values()]) clearTimeout(timer);
    for (const socket of room.watchers) {
      socket.data = {};
      socket.emit('closed');
    }
    room.watchers.clear();
    rooms.delete(room.game.code);
  }

  /** ตั้ง timer ของช่วงเกมปัจจุบัน (ไม่รีเซ็ตถ้ายังอยู่จังหวะเดิม) */
  function schedule(room) {
    const { game } = room;
    let key = null;
    let delay = 0;
    let action = null;

    if (game.phase === 'placing' || game.phase === 'command') {
      key = `${game.phase}:${game.deadline}`;
      delay = game.deadline - Date.now();
      action = () => (game.phase === 'placing' ? game.autoPlace() : game.lockCommands());
    } else if (game.phase === 'reveal') {
      // ใช้จำนวนจังหวะที่เหลือเป็น key เพื่อไม่ให้เหตุการณ์อื่นเลื่อนเวลาออกไป
      const pending = game.current ? game.current.pending.length : 0;
      key = `reveal:${game.round}:${game.turns.length}:${pending}:${game.current?.shooterId}`;
      const type = game.lastEvent?.nuke ? 'nuke' : game.lastEvent?.type;
      delay = type === 'reveal' ? config.delays.start : config.delays[type] ?? config.delays.shot;
      action = () => game.step();
    }

    if (key === room.timerKey) return;
    clearTimeout(room.timer);
    room.timerKey = key;
    if (!action) return;
    room.timer = setTimeout(() => {
      room.timerKey = null;
      try {
        action();
      } catch (err) {
        console.error(`[room ${game.code}]`, err);
      }
      update(room);
    }, Math.max(0, delay));
  }

  const between = ([min, max]) => min + Math.random() * (max - min);

  /**
   * ให้บอทส่งคำสั่งทีละตัว เว้นจังหวะให้ดูเป็นธรรมชาติ
   * โหมดส่งก่อนยิงก่อน: ระหว่างยังมีคนจริงไม่ได้ส่ง บอทแต่ละตัวส่งตามเวลาที่สุ่มไว้ จะได้ไม่ชิงยิงก่อนทุกครั้ง
   * เมื่อคนจริงส่งครบแล้ว บอทที่เหลือส่งต่อกันเร็วๆ ตามลำดับที่สุ่มไว้
   */
  function scheduleBots(room) {
    const { game } = room;
    const bots = game.pendingBots();
    if (!bots.length) {
      clearTimeout(room.botTimer);
      room.botTimer = null;
      room.botPlan = null;
      return;
    }
    const fastest = game.settings.turnOrder === 'fastest';
    const racing = fastest && game.pendingHumans().length > 0;
    const key = `${game.round}:${racing}`;
    if (room.botTimer && room.botKey === key) return;
    clearTimeout(room.botTimer);
    room.botKey = key;

    let bot = bots[0];
    let delay = between(config.botDelayMs);
    if (fastest) {
      room.botPlan ??= new Map();
      // ไม่เกิน 70% ของเวลาสั่งยิง บอทจะได้ส่งทันก่อนหมดเวลา
      const max = Math.min(config.botRaceMs[1], game.settings.commandSeconds * 700);
      const min = Math.min(config.botRaceMs[0], max / 2);
      for (const { id } of bots) if (!room.botPlan.has(id)) room.botPlan.set(id, Date.now() + between([min, max]));
      bot = bots.reduce((a, b) => (room.botPlan.get(b.id) < room.botPlan.get(a.id) ? b : a));
      if (racing) delay = Math.max(0, room.botPlan.get(bot.id) - Date.now());
    }

    room.botTimer = setTimeout(() => {
      room.botTimer = null;
      if (!room.game.pendingBots().some((b) => b.id === bot.id)) return update(room);
      try {
        room.game.botAct(bot.id);
      } catch (err) {
        console.error(`[room ${room.game.code}] บอท`, err);
        room.game.submit(bot.id, []);
      }
      update(room);
    }, delay);
  }

  /** มุมมองของผู้เล่นหรือผู้ชม (playerId = null) พร้อมจำนวนผู้ชมของห้อง */
  const viewFor = (room, playerId) => ({ ...room.game.view(playerId), spectators: room.watchers.size });

  function update(room) {
    if (!rooms.has(room.game.code)) return;
    schedule(room);
    scheduleBots(room);
    for (const [playerId, socket] of room.sockets) socket.emit('state', viewFor(room, playerId));
    if (room.watchers.size) {
      const view = viewFor(room, null);
      for (const socket of room.watchers) socket.emit('state', view);
    }
    watchAbsent(room);
    watchEmpty(room);
  }

  /** คนที่หลุดอยู่: หัวห้องถูกย้ายก่อน และเมื่อหลุดนานจะถามหัวห้องว่าจะเตะออกไหม ไม่มีใครถูกนำออกเอง */
  function watchAbsent(room) {
    const { game } = room;
    for (const player of game.players) {
      if (player.connected || player.left) continue;
      const { id } = player;
      if (!room.hostTimers.has(id)) {
        room.hostTimers.set(id, setTimeout(() => {
          game.ensureHost();
          update(room);
        }, config.hostGraceMs));
      }
      // ถามค้างอยู่แล้วไม่ต้องนับ ถ้าตอบว่าไม่เตะ overdue จะถูกล้าง แล้วนับใหม่ตรงนี้
      if (player.overdue || room.awayTimers.has(id)) continue;
      room.awayTimers.set(id, setTimeout(() => {
        room.awayTimers.delete(id);
        game.markOverdue(id);
        update(room);
      }, config.awayAskMs));
    }
  }

  /** ยกเลิกการนับเวลาหลุดของที่นั่งนี้ */
  function stopWaiting(room, playerId) {
    for (const timers of [room.hostTimers, room.awayTimers]) {
      clearTimeout(timers.get(playerId));
      timers.delete(playerId);
    }
  }

  function watchEmpty(room) {
    if (room.sockets.size > 0) {
      clearTimeout(room.emptyTimer);
      room.emptyTimer = null;
    } else if (!room.emptyTimer) {
      room.emptyTimer = setTimeout(() => destroyRoom(room), config.emptyRoomMs);
    }
  }

  function attach(socket, room, player) {
    const previous = room.sockets.get(player.id);
    if (previous && previous !== socket) {
      previous.data = {};
      previous.emit('replaced');
    }
    stopWaiting(room, player.id);
    room.sockets.set(player.id, socket);
    socket.data = { code: room.game.code, playerId: player.id };
    room.game.setConnected(player.id, true);
    return { code: room.game.code, token: player.token, playerId: player.id };
  }

  /** เข้าชมห้อง ดูได้อย่างเดียว ไม่ได้ที่นั่งในเกม */
  function watch(socket, room) {
    const here = socket.data.code === room.game.code;
    if (here && !socket.data.watching) throw new GameError('คุณอยู่ในห้องนี้แล้ว');
    if (!here) {
      const { maxSpectators } = Rules.LIMITS;
      if (room.watchers.size >= maxSpectators) throw new GameError(`ผู้ชมเต็มแล้ว (สูงสุด ${maxSpectators} คน)`);
      leave(socket);
      room.watchers.add(socket);
      socket.data = { code: room.game.code, watching: true };
    }
    update(room);
    return { code: room.game.code, spectator: true };
  }

  /** ออกจากห้องปัจจุบันแบบตั้งใจ */
  function leave(socket) {
    const { code, playerId, watching } = socket.data;
    socket.data = {};
    const room = rooms.get(code);
    if (!room) return;
    if (watching) {
      room.watchers.delete(socket);
      return update(room);
    }
    room.sockets.delete(playerId);
    room.game.removePlayer(playerId);
    if (!room.game.hasHumans()) destroyRoom(room); // เหลือแต่บอทก็ปิดห้อง
    else update(room);
  }

  /** การเชื่อมต่อหลุด: ยังเก็บที่นั่งไว้ให้กลับเข้ามาได้ */
  function disconnect(socket) {
    const { code, playerId, watching } = socket.data;
    if (watching) return leave(socket);
    const room = rooms.get(code);
    if (!room || room.sockets.get(playerId) !== socket) return;
    room.sockets.delete(playerId);
    room.game.setConnected(playerId, false);
    update(room);
  }

  /** หน้าต่างที่ถือที่นั่งอยู่ยังตอบสนองไหม (มือถือที่พับแอปหรือเน็ตหลุดจะไม่ตอบ ทั้งที่ยังไม่ถูกตัดการเชื่อมต่อ) */
  const isAlive = (socket) => new Promise((resolve) => {
    socket.timeout(config.aliveMs).emit('alive', (err) => resolve(!err));
  });

  io.on('connection', (socket) => {
    socket.data = {};

    function on(event, handler) {
      socket.on(event, async (...args) => {
        const reply = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
        try {
          reply({ ok: true, ...(await handler(args[0] || {})) });
        } catch (err) {
          if (!(err instanceof GameError)) console.error(`[${event}]`, err);
          reply({ ok: false, error: err instanceof GameError ? err.message : 'เกิดข้อผิดพลาด' });
        }
      });
    }

    /** คำสั่งของผู้เล่นที่อยู่ในห้องแล้ว */
    function inRoom(event, handler) {
      on(event, (payload) => {
        const room = rooms.get(socket.data.code);
        if (!room) throw new GameError('คุณไม่ได้อยู่ในห้อง');
        if (socket.data.watching) throw new GameError('ผู้ชมดูได้อย่างเดียว');
        handler(room.game, socket.data.playerId, payload);
        update(room);
        return {};
      });
    }

    on('create', ({ name }) => {
      if (!String(name ?? '').trim()) throw new GameError('กรุณาใส่ชื่อ');
      leave(socket);
      const room = createRoom();
      const result = attach(socket, room, room.game.addPlayer(name));
      update(room);
      return result;
    });

    on('join', ({ code, name, token, sameTab }) => {
      const room = rooms.get(String(code ?? '').trim().toUpperCase());
      if (!room) throw new GameError('ไม่พบห้องนี้');

      // แท็บเดิมที่ถูกนำออกต้องไม่กลับเข้าห้องเอง ถ้าอยากเข้าใหม่ต้องกดเข้าห้องเอง
      if (sameTab && room.game.wasKicked(token)) throw new GameError(KICKED);

      // กลับเข้าที่นั่งเดิม: แท็บเดิม หรือเจ้าของที่นั่งหลุดอยู่
      const seat = typeof token === 'string' ? room.game.findByToken(token) : null;
      if (seat && (sameTab || !room.sockets.has(seat.id))) {
        if (socket.data.code && (socket.data.code !== room.game.code || socket.data.playerId !== seat.id)) leave(socket);
        const result = attach(socket, room, seat);
        update(room);
        return result;
      }

      if (socket.data.code === room.game.code && !socket.data.watching) throw new GameError('คุณอยู่ในห้องนี้แล้ว');
      // ห้องที่เริ่มเกมแล้ว คนใหม่เข้าได้แค่เป็นผู้ชม คนที่มีที่นั่งอยู่ต้องย้ายที่นั่งมาแทน (resume)
      if (room.game.phase !== 'lobby') {
        if (seat) return { ok: false, busy: true, error: 'ที่นั่งเดิมของคุณเปิดอยู่ในหน้าต่างอื่น' };
        return watch(socket, room);
      }
      const player = room.game.addPlayer(name);
      leave(socket);
      const result = attach(socket, room, player);
      update(room);
      return result;
    });

    /** ผู้ชมที่หลุดแล้วต่อใหม่ กลับมาดูต่อ ไม่สร้างผู้เล่น แม้ห้องกลับไปรออยู่แล้ว */
    on('watch', ({ code }) => {
      const room = rooms.get(String(code ?? '').trim().toUpperCase());
      if (!room) throw new GameError('ห้องที่คุณดูอยู่ปิดแล้ว');
      return watch(socket, room);
    });

    /** กลับเข้าที่นั่งเดิมด้วย token เท่านั้น ไม่สร้างผู้เล่นใหม่ (ใช้ตอนเปิดหน้าเว็บใหม่) */
    on('resume', async ({ code, token, takeover }) => {
      const find = () => {
        const room = rooms.get(String(code ?? '').trim().toUpperCase());
        if (!room) throw new GameError('ห้องเดิมปิดไปแล้ว');
        if (room.game.wasKicked(token)) throw new GameError(KICKED);
        const seat = typeof token === 'string' ? room.game.findByToken(token) : null;
        if (!seat) throw new GameError('ที่นั่งเดิมของคุณไม่อยู่ในห้องนี้แล้ว');
        return { room, seat };
      };
      const before = find();
      const holder = before.room.sockets.get(before.seat.id);
      // หน้าต่างเดิมที่ยังใช้งานอยู่ ต้องกดยืนยันก่อนจึงย้ายที่นั่งมาได้
      if (holder && holder !== socket && takeover !== true && await isAlive(holder)) {
        return { ok: false, busy: true, error: 'ที่นั่งเดิมเปิดอยู่ในหน้าต่างอื่น' };
      }
      // ระหว่างรอคำตอบ ห้องหรือการเชื่อมต่อนี้อาจเปลี่ยนไปแล้ว
      const { room, seat } = find();
      if (!socket.connected) return {};
      const { code: current, playerId } = socket.data;
      if (current && (current !== room.game.code || playerId !== seat.id)) throw new GameError('คุณอยู่ในห้องอื่นแล้ว');
      const result = attach(socket, room, seat);
      update(room);
      return result;
    });

    /** หน้าเว็บที่กลับมาจากพื้นหลังขอสถานะล่าสุด และใช้ตรวจว่าการเชื่อมต่อยังใช้ได้จริง */
    on('sync', () => {
      const room = rooms.get(socket.data.code);
      const watching = Boolean(room?.watchers.has(socket));
      const inRoom = watching || room?.sockets.get(socket.data.playerId) === socket;
      if (inRoom) socket.emit('state', viewFor(room, watching ? null : socket.data.playerId));
      return { inRoom };
    });

    on('leave', () => {
      leave(socket);
      return {};
    });

    inRoom('settings', (game, id, payload) => game.updateSettings(id, payload));
    inRoom('addBot', (game, id, { level }) => game.addBot(id, level));
    inRoom('removeBot', (game, id, { botId }) => game.removeBot(id, botId));
    inRoom('absent', (game, id, { playerId, kick }) => game.resolveAbsent(id, playerId, kick));
    inRoom('start', (game, id) => game.start(id));
    inRoom('place', (game, id, { ships }) => game.placeShips(id, ships));
    inRoom('unready', (game, id) => game.unready(id));
    inRoom('draft', (game, id, { shots }) => game.setDraft(id, shots));
    inRoom('escape', (game, id, { cell }) => game.escape(id, cell));
    inRoom('item', (game, id, { type, target, cell }) => game.useItem(id, type, { target, cell }));
    inRoom('submit', (game, id, { shots }) => game.submit(id, shots));
    inRoom('rematch', (game, id) => game.rematch(id));

    socket.on('disconnect', () => disconnect(socket));
  });

  function close() {
    for (const room of [...rooms.values()]) destroyRoom(room);
    return new Promise((resolve) => io.close(() => resolve()));
  }

  return { app, server, io, rooms, close };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createApp();
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `พอร์ต ${port} ถูกใช้อยู่ ลองตั้งค่า PORT เป็นเลขอื่น` : err);
    process.exit(1);
  });
  server.listen(port, () => {
    console.log(`เปิดเกมได้ที่  http://localhost:${port}`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) console.log(`เครื่องอื่นในวง LAN: http://${net.address}:${port}`);
      }
    }
  });
}

module.exports = { createApp };
