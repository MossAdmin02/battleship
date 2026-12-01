// เล่นจริงผ่าน socket ตั้งแต่สร้างห้องจนจบเกม
const test = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { createApp } = require('../server');
const Rules = require('../public/shared');

async function start(t, options = {}) {
  const app = createApp({ delays: { start: 5, open: 5, shot: 5, idle: 5 }, ...options });
  await new Promise((resolve) => app.server.listen(0, resolve));
  const url = `http://localhost:${app.server.address().port}`;
  const sockets = [];
  t.after(async () => {
    sockets.forEach((s) => s.disconnect());
    await app.close();
  });

  async function client() {
    const socket = io(url, { transports: ['websocket'], forceNew: true });
    sockets.push(socket);
    const c = { socket, state: null };
    socket.on('state', (state) => { c.state = state; });
    c.send = (event, payload = {}) => socket.timeout(2000).emitWithAck(event, payload);
    c.until = (check) => new Promise((resolve, reject) => {
      if (c.state && check(c.state)) return resolve(c.state);
      const timer = setTimeout(() => reject(new Error('รอสถานะนานเกินไป')), 3000);
      const listener = (state) => {
        if (!check(state)) return;
        clearTimeout(timer);
        socket.off('state', listener);
        resolve(state);
      };
      socket.on('state', listener);
    });
    await new Promise((resolve) => socket.on('connect', resolve));
    return c;
  }
  return { app, url, client };
}

test('สร้างห้อง เข้าห้อง และเล่นจนจบ', async (t) => {
  const { url, client } = await start(t);
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.match((await fetch(`${url}/img/hero`)).headers.get('content-type'), /^image\//);
  for (const file of ['/', '/app.js', '/shared.js', '/styles.css', '/socket.io/socket.io.js']) {
    assert.equal((await fetch(url + file)).status, 200, file);
  }

  const a = await client();
  const b = await client();
  const created = await a.send('create', { name: 'A' });
  assert.ok(created.ok);
  assert.match(created.code, /^[A-Z2-9]{4}$/);
  assert.equal((await b.send('join', { code: 'ZZZZ', name: 'B' })).ok, false);
  const joined = await b.send('join', { code: created.code.toLowerCase(), name: 'B' });
  assert.ok(joined.ok);

  assert.equal((await b.send('start')).ok, false);
  assert.ok((await a.send('settings', { startBullets: 10 })).ok);
  assert.ok((await a.send('start')).ok);
  const fleet = Rules.randomFleet();
  await a.send('place', { ships: fleet });
  await b.send('place', { ships: fleet });
  await a.until((s) => s.phase === 'command');
  assert.equal(a.state.players[1].ships.length, 0);

  const shots = fleet.flatMap((s) => Rules.cellsOf(s)).map((cell) => ({ target: joined.playerId, cell }));
  assert.ok((await a.send('submit', { shots })).ok);
  assert.ok((await b.send('submit', { shots: [] })).ok);
  const over = await b.until((s) => s.phase === 'over');
  assert.deepEqual(over.winnerIds, [created.playerId]);

  assert.ok((await a.send('rematch')).ok);
  await b.until((s) => s.phase === 'lobby');
});

test('ซื้อไอเทมผ่าน socket: ผลเรดาร์ส่งให้คนซื้อคนเดียว และข้อมูลผิดถูกปฏิเสธ', async (t) => {
  const { client } = await start(t);
  const a = await client();
  const b = await client();
  const { code } = await a.send('create', { name: 'A' });
  await b.send('join', { code, name: 'B' });
  assert.ok((await a.send('settings', { itemRadar: true, itemNuke: true, startBullets: 10 })).ok);
  await a.send('start');
  for (const c of [a, b]) await c.send('place', { ships: Rules.randomFleet() });
  const enemy = (await a.until((s) => s.phase === 'command')).players[1].id;

  for (const payload of [{}, { type: 'shield' }, { type: 'toString' }, { type: 'radar' }, { type: 'radar', target: enemy, cell: 'x' }]) {
    assert.equal((await a.send('item', payload)).ok, false, JSON.stringify(payload));
  }
  assert.equal((await a.send('item', null)).ok, false);
  assert.ok((await a.send('item', { type: 'radar', target: enemy, cell: 12 })).ok);
  const mine = await a.until((s) => s.myScans.length === 1);
  assert.equal(typeof mine.myScans[0].found, 'boolean');
  assert.equal(mine.players[0].bullets, 10 - Rules.ITEMS.radar.cost);
  const theirs = await b.until((s) => s.phase === 'command');
  assert.deepEqual([theirs.myScans, theirs.players[0].bullets, theirs.players[0].item], [[], 10, null]);
});

test('หลุดแล้วกลับเข้าที่นั่งเดิมได้ และข้อมูลแปลกๆ ไม่ทำให้เซิร์ฟเวอร์ล่ม', async (t) => {
  const { client } = await start(t);
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  const seat = await b.send('join', { code: room.code, name: 'B' });
  await a.send('start');
  b.socket.disconnect();
  await a.until((s) => s.players[1]?.connected === false);

  const again = await client();
  const back = await again.send('join', { code: room.code, token: seat.token });
  assert.equal(back.playerId, seat.playerId);
  await a.until((s) => s.players[1].connected);

  // อีกแท็บที่ใช้ token เดียวกันขณะเจ้าของยังออนไลน์ จะแย่งที่นั่งไม่ได้
  const intruder = await client();
  assert.equal((await intruder.send('join', { code: room.code, name: 'C', token: seat.token })).ok, false);

  for (const payload of [null, 5, 'x', {}, { ships: 'x' }, { shots: [{}] }]) {
    for (const event of ['create', 'join', 'settings', 'place', 'draft', 'submit']) {
      await intruder.send(event, payload);
    }
  }
  intruder.socket.emit('start');
  assert.ok((await again.send('place', { ships: Rules.randomFleet() })).ok);
});

test('เปิดหน้าใหม่กลับเข้าที่นั่งเดิม: ไม่แย่งหน้าต่างที่ยังตอบ รับต่อจากหน้าต่างที่ค้าง', async (t) => {
  const { client } = await start(t, { aliveMs: 150 });
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  const seat = await b.send('join', { code: room.code, name: 'B' });
  await a.send('start');
  b.socket.on('alive', (reply) => reply()); // หน้าต่างที่ยังใช้งานอยู่

  const second = await client();
  const ask = { code: room.code.toLowerCase(), token: seat.token };
  const busy = await second.send('resume', ask);
  assert.deepEqual([busy.ok, busy.busy], [false, true]);
  assert.equal((await b.send('sync')).inRoom, true);

  // หน้าต่างเดิมค้าง (ยังเชื่อมต่ออยู่แต่ไม่ตอบ)
  b.socket.off('alive');
  let replaced = false;
  b.socket.on('replaced', () => { replaced = true; });
  const back = await second.send('resume', ask);
  assert.deepEqual([back.ok, back.playerId], [true, seat.playerId]);
  await second.until((s) => s.you === seat.playerId && s.phase === 'placing');
  assert.equal((await b.send('sync')).inRoom, false);
  assert.ok(replaced);
  assert.equal(a.state.players.length, 2, 'ไม่มีผู้เล่นเพิ่ม');

  // ย้ายมาเองได้แม้หน้าต่างเดิมยังตอบ
  second.socket.on('alive', (reply) => reply());
  const third = await client();
  assert.equal((await third.send('resume', ask)).busy, true);
  assert.equal((await third.send('resume', { ...ask, takeover: true })).playerId, seat.playerId);
});

test('กลับเข้าที่นั่งเดิมไม่สร้างผู้เล่นใหม่ และขอสถานะล่าสุดได้', async (t) => {
  const { client } = await start(t, { aliveMs: 100 });
  const a = await client();
  const room = await a.send('create', { name: 'A' });
  const stranger = await client();
  for (const payload of [null, {}, { code: 'ZZZZ', token: 'x' }, { code: room.code }, { code: room.code, token: 'x' }, { code: room.code, token: {} }]) {
    const res = await stranger.send('resume', payload);
    assert.equal(res.ok, false, JSON.stringify(payload));
  }
  assert.equal((await stranger.send('sync')).inRoom, false);
  assert.equal(a.state.players.length, 1);

  // ห้องอื่นที่นั่งอยู่แล้ว ไม่ถูกทิ้งเพราะคำขอกลับห้องเก่า
  await stranger.send('create', { name: 'S' });
  const res = await stranger.send('resume', { code: room.code, token: room.token });
  assert.equal(res.ok, false);

  a.state = null;
  assert.equal((await a.send('sync')).inRoom, true);
  assert.equal(a.state.code, room.code);
});

test('หัวห้องหลุดนาน ย้ายหัวห้องแต่ยังเก็บที่นั่ง และหัวห้องคนใหม่นำคนที่หลุดออกได้', async (t) => {
  const { client } = await start(t, { hostGraceMs: 60 });
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  const seat = await b.send('join', { code: room.code, name: 'B' });
  assert.equal((await b.send('removeBot', { botId: room.playerId })).ok, false);
  a.socket.disconnect();
  const moved = await b.until((s) => s.hostId === seat.playerId);
  assert.equal(moved.players.length, 2, 'ที่นั่งยังอยู่');

  const again = await client();
  assert.equal((await again.send('resume', { code: room.code, token: room.token })).playerId, room.playerId);
  assert.equal((await b.send('removeBot', { botId: room.playerId })).ok, false, 'ออนไลน์อยู่ นำออกไม่ได้');
  again.socket.disconnect();
  await b.until((s) => s.players[0].connected === false);
  assert.ok((await b.send('removeBot', { botId: room.playerId })).ok);
  await b.until((s) => s.players.length === 1);
});

test('คนที่หลุดตอนเล่นอีกรอบยังมีที่นั่งในห้องรอ', async (t) => {
  const { app, client } = await start(t);
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  const seat = await b.send('join', { code: room.code, name: 'B' });
  await a.send('start');
  b.socket.disconnect();
  await a.until((s) => s.players[1]?.connected === false);
  const { game } = app.rooms.get(room.code);
  game.finish([room.playerId], 'last');
  await a.send('rematch');
  await a.until((s) => s.phase === 'lobby' && s.players.length === 2);
  const again = await client();
  assert.equal((await again.send('resume', { code: room.code, token: seat.token })).playerId, seat.playerId);
});

test('หลุดนานเกินกำหนด: ถามหัวห้อง ถ้ารอต่อจะถามอีกรอบ ถ้าเตะจึงออก', async (t) => {
  const { app, client } = await start(t, { awayAskMs: 150 });
  const a = await client();
  const b = await client();
  const c = await client();
  const room = await a.send('create', { name: 'A' });
  const seatB = await b.send('join', { code: room.code, name: 'B' });
  const seatC = await c.send('join', { code: room.code, name: 'C' });
  await a.send('start');
  for (const player of [a, b, c]) await player.send('place', { ships: Rules.randomFleet() });
  c.socket.disconnect();
  await a.until((s) => s.players[2]?.connected === false);
  assert.deepEqual(a.state.askKick, [], 'ยังไม่ครบเวลา');

  const asked = await a.until((s) => s.askKick.length === 1);
  assert.equal(asked.askKick[0].id, seatC.playerId);
  await b.until((s) => s.players[2].connected === false);
  assert.deepEqual(b.state.askKick, [], 'ถามเฉพาะหัวห้อง');
  assert.equal((await b.send('absent', { playerId: seatC.playerId, kick: true })).ok, false);
  assert.equal((await a.send('absent', { playerId: seatC.playerId, kick: 'yes' })).ok, false);
  assert.equal((await a.send('absent', { playerId: seatB.playerId, kick: true })).ok, false, 'ออนไลน์อยู่');

  const before = Date.now();
  assert.ok((await a.send('absent', { playerId: seatC.playerId, kick: false })).ok);
  await a.until((s) => s.askKick.length === 0);
  await a.until((s) => s.askKick.length === 1);
  assert.ok(Date.now() - before >= 140, 'นับใหม่ครบรอบก่อนถามอีกครั้ง');
  assert.equal(app.rooms.get(room.code).game.players.length, 3);

  assert.ok((await a.send('absent', { playerId: seatC.playerId, kick: true })).ok);
  const after = await a.until((s) => s.players[2].left);
  assert.deepEqual([after.players[2].alive, after.askKick], [false, []]);
  assert.ok(after.log.some((e) => e.type === 'left' && e.kicked));

  // คนที่ถูกเตะกลับมา ได้รับแจ้ง ทั้งแท็บเดิมและหน้าใหม่
  const back = await client();
  for (const [event, payload] of [
    ['resume', { code: room.code, token: seatC.token }],
    ['join', { code: room.code, name: 'C', token: seatC.token, sameTab: true }],
  ]) {
    const res = await back.send(event, payload);
    assert.equal(res.ok, false);
    assert.match(res.error, /ถูกนำออก/);
  }
});

test('หัวห้องหลุด: คนถัดไปตามที่นั่งเป็นคนถูกถาม และคนที่กลับมาคำถามหายไป', async (t) => {
  const { client } = await start(t, { awayAskMs: 100 });
  const a = await client();
  const b = await client();
  const c = await client();
  const room = await a.send('create', { name: 'A' });
  const seatB = await b.send('join', { code: room.code, name: 'B' });
  await c.send('join', { code: room.code, name: 'C' });
  a.socket.disconnect();
  await b.until((s) => s.askKick.some((p) => p.id === room.playerId));
  await c.until((s) => s.players[0].connected === false);
  assert.deepEqual(c.state.askKick, []);
  assert.equal(b.state.hostId, room.playerId, 'ยังไม่ครบเวลาย้ายหัวห้อง ก็ถามคนถัดไปได้');
  assert.equal(b.state.you, seatB.playerId);

  const again = await client();
  assert.ok((await again.send('resume', { code: room.code, token: room.token })).ok);
  await b.until((s) => s.askKick.length === 0);

  // เตะในห้องรอ แล้วกดเข้าห้องใหม่เองได้
  again.socket.disconnect();
  await b.until((s) => s.askKick.length === 1);
  await b.send('absent', { playerId: room.playerId, kick: true });
  await b.until((s) => s.players.length === 2 && s.hostId === seatB.playerId);
  const manual = await client();
  assert.ok((await manual.send('join', { code: room.code, name: 'A', token: room.token })).ok);
});

test('เล่นกับบอทผ่านเซิร์ฟเวอร์จนจบ และเหลือแต่บอทแล้วห้องปิด', async (t) => {
  const { app, client } = await start(t, { botDelayMs: [2, 5] });
  const a = await client();
  const room = await a.send('create', { name: 'A' });
  assert.ok((await a.send('addBot', { level: 'hard' })).ok);
  assert.ok((await a.send('addBot', { level: 'easy' })).ok);
  assert.equal((await a.send('addBot', {})).ok, false);
  assert.equal((await a.send('removeBot', { botId: room.playerId })).ok, false);

  // ผู้เล่นคนไม่ยิง แค่ส่งคำสั่งว่างทุกรอบ ปล่อยให้บอทเล่น
  let sentRound = 0;
  a.socket.on('state', (s) => {
    const me = s.players.find((p) => p.id === s.you);
    if (s.phase === 'command' && me.alive && !me.submitted && s.round > sentRound) {
      sentRound = s.round;
      a.socket.emit('submit', { shots: [] });
    }
  });
  await a.send('start');
  await a.send('place', { ships: Rules.randomFleet() });
  const over = await a.until((s) => s.phase === 'over');
  assert.ok(over.winnerIds.length >= 1);
  assert.ok(over.log.length > 0);

  await a.send('rematch');
  await a.until((s) => s.phase === 'lobby' && s.players.length === 3);
  await a.send('leave');
  assert.equal(app.rooms.size, 0);
});

test('ส่งก่อนยิงก่อน: บอทรอจังหวะของตัวเอง พอคนส่งครบจึงส่งต่อทันที', async (t) => {
  const { app, client } = await start(t, { botDelayMs: [2, 5], botRaceMs: [60_000, 60_000], delays: { start: 60_000 } });
  const a = await client();
  const room = await a.send('create', { name: 'A' });
  await a.send('addBot', { level: 'hard' });
  await a.send('addBot', { level: 'easy' });
  assert.ok((await a.send('settings', { turnOrder: 'fastest' })).ok);
  await a.send('start');
  await a.send('place', { ships: Rules.randomFleet() });
  await a.until((s) => s.phase === 'command');
  await new Promise((resolve) => setTimeout(resolve, 150));
  const { game } = app.rooms.get(room.code);
  assert.equal(game.pendingBots().length, 2, 'บอทยังไม่ถึงเวลาส่ง');

  const target = a.state.players[1].id;
  await a.send('submit', { shots: [{ target, cell: 0 }] });
  const shown = await a.until((s) => s.phase === 'reveal');
  assert.equal(shown.reveal.order[0], room.playerId, 'คนส่งก่อนได้ยิงก่อน');
});

test('ส่งก่อนยิงก่อน: บอทส่งเองได้แม้คนจริงยังไม่ส่ง', async (t) => {
  const { app, client } = await start(t, { botRaceMs: [20, 60] });
  const a = await client();
  const room = await a.send('create', { name: 'A' });
  await a.send('addBot', { level: 'hard' });
  await a.send('addBot', { level: 'easy' });
  await a.send('settings', { turnOrder: 'fastest' });
  await a.send('start');
  await a.send('place', { ships: Rules.randomFleet() });
  await a.until((s) => s.phase === 'command' && s.players.filter((p) => p.isBot).every((p) => p.submitted));
  assert.equal(app.rooms.get(room.code).game.pendingHumans().length, 1);
});

test('หมดเวลาแล้วเกมเดินต่อเอง และห้องร้างถูกลบ', async (t) => {
  const { app, client } = await start(t, { emptyRoomMs: 50 });
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  await b.send('join', { code: room.code, name: 'B' });
  await a.send('start');
  const { game } = app.rooms.get(room.code);
  // ย่นเวลาของช่วงนี้ แล้วกระตุ้นให้ตั้ง timer ใหม่
  game.deadline = Date.now() + 30;
  await b.send('unready');
  await a.until((s) => s.phase === 'command');
  game.deadline = Date.now() + 30;
  await a.send('draft', { shots: [] });
  await a.until((s) => s.round === 2);

  a.socket.disconnect();
  b.socket.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(app.rooms.size, 0);
});

test('ผู้ชม: เข้าได้เมื่อเริ่มเกมแล้ว สั่งอะไรไม่ได้ ไม่เห็นความลับ และกลับมาดูต่อได้', async (t) => {
  const { app, client } = await start(t);
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  await b.send('join', { code: room.code, name: 'B' });
  await a.send('settings', { startBullets: 10, itemRadar: true, itemShield: true });
  await a.send('start');

  const c = await client();
  const watched = await c.send('join', { code: room.code.toLowerCase() });
  assert.deepEqual(watched, { ok: true, code: room.code, spectator: true });
  const placing = await c.until((s) => s.phase === 'placing');
  assert.deepEqual([placing.you, placing.players.length], [null, 2]);
  await a.until((s) => s.spectators === 1);

  for (const player of [a, b]) await player.send('place', { ships: Rules.randomFleet() });
  const enemy = (await a.until((s) => s.phase === 'command')).players[1].id;
  await a.send('item', { type: 'radar', target: enemy, cell: 0 });
  await a.send('draft', { shots: [{ target: enemy, cell: 3 }] });
  await b.send('item', { type: 'shield' });
  await c.send('sync');
  const seen = await c.until((s) => s.phase === 'command');
  assert.deepEqual(seen.players.map((p) => [p.ships, p.bullets, p.item]), [[[], 10, null], [[], 10, null]]);
  assert.deepEqual([seen.myShots, seen.myScans, seen.askKick], [[], [], []]);

  for (const event of ['settings', 'addBot', 'removeBot', 'absent', 'start', 'place', 'unready', 'draft', 'escape', 'item', 'submit', 'rematch']) {
    const res = await c.send(event, { shots: [], playerId: enemy, kick: true });
    assert.deepEqual([res.ok, res.error], [false, 'ผู้ชมดูได้อย่างเดียว'], event);
  }
  assert.equal((await c.send('sync')).inRoom, true);
  assert.equal((await a.send('watch', { code: room.code })).ok, false, 'ผู้เล่นเปลี่ยนเป็นผู้ชมในห้องเดิมไม่ได้');

  // หลุดแล้วจำนวนผู้ชมลด ต่อใหม่ดูต่อได้
  c.socket.disconnect();
  await a.until((s) => s.spectators === 0);
  const d = await client();
  assert.ok((await d.send('watch', { code: room.code })).ok);
  await a.until((s) => s.spectators === 1);

  // เล่นอีกรอบ: ผู้ชมยังดูห้องรอ และกดเข้าเล่นได้
  const { game } = app.rooms.get(room.code);
  game.finish([room.playerId], 'last');
  await a.send('rematch');
  await d.until((s) => s.phase === 'lobby' && s.you === null);
  assert.ok((await d.send('watch', { code: room.code })).ok, 'ต่อใหม่ในห้องรอยังเป็นผู้ชม');
  assert.equal(game.players.length, 2);
  const seat = await d.send('join', { code: room.code, name: 'D' });
  assert.ok(seat.ok && seat.playerId && !seat.spectator);
  await a.until((s) => s.players.length === 3 && s.spectators === 0);
  await d.until((s) => s.you === seat.playerId);

  // ห้องรอที่เต็มแล้วไม่กลายเป็นผู้ชม
  while (game.players.length < Rules.LIMITS.maxPlayers) await a.send('addBot', { level: 'easy' });
  const late = await client();
  const full = await late.send('join', { code: room.code, name: 'E' });
  assert.equal(full.ok, false);
  assert.match(full.error, /ห้องเต็ม/);
});

test('ผู้ชม: เจ้าของที่นั่งไม่กลายเป็นผู้ชม จำกัดจำนวน และได้รับแจ้งเมื่อห้องปิด', async (t) => {
  const { app, client } = await start(t, { emptyRoomMs: 80 });
  const a = await client();
  const b = await client();
  const room = await a.send('create', { name: 'A' });
  const seat = await b.send('join', { code: room.code, name: 'B' });
  await a.send('start');

  const tab = await client();
  const busy = await tab.send('join', { code: room.code, name: 'B', token: seat.token });
  assert.deepEqual([busy.ok, busy.busy], [false, true]);

  const watchers = [];
  for (let i = 0; i < Rules.LIMITS.maxSpectators; i++) {
    const w = await client();
    assert.ok((await w.send('join', { code: room.code })).ok);
    watchers.push(w);
  }
  const over = await tab.send('join', { code: room.code });
  assert.equal(over.ok, false);
  assert.match(over.error, /ผู้ชมเต็ม/);
  assert.ok((await watchers[0].send('join', { code: room.code })).ok, 'คนที่ดูอยู่แล้วไม่นับซ้ำ');

  // ย้ายไปสร้างห้องใหม่ ถือว่าเลิกดูห้องเดิม
  assert.ok((await watchers[0].send('create', { name: 'W' })).ok);
  await a.until((s) => s.spectators === Rules.LIMITS.maxSpectators - 1);
  assert.ok((await watchers[1].send('leave')).ok);
  await a.until((s) => s.spectators === Rules.LIMITS.maxSpectators - 2);
  assert.equal((await watchers[1].send('sync')).inRoom, false);

  // ผู้ชมไม่ทำให้ห้องร้างอยู่ต่อ
  const closed = new Promise((resolve) => watchers[2].socket.once('closed', resolve));
  a.socket.disconnect();
  b.socket.disconnect();
  await closed;
  assert.equal(app.rooms.has(room.code), false);
  assert.equal((await watchers[2].send('sync')).inRoom, false);
  const gone = await watchers[2].send('watch', { code: room.code });
  assert.equal(gone.ok, false);
});
