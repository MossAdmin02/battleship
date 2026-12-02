const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../server/game');
const Rules = require('../public/shared');
const Bot = require('../server/bot');

// A1-A3, B1-B2, C1, D1  (ช่องว่าง เช่น E5 = 24)
const FLEET = [
  { size: 3, r: 0, c: 0, dir: 'h' },
  { size: 2, r: 1, c: 0, dir: 'h' },
  { size: 1, r: 2, c: 0, dir: 'h' },
  { size: 1, r: 3, c: 0, dir: 'h' },
];
const SHIP_CELLS = FLEET.flatMap((s) => Rules.cellsOf(s));

function setup(count = 2, settings = {}) {
  const game = new Game('TEST');
  const players = Array.from({ length: count }, (_, i) => game.addPlayer(`P${i + 1}`));
  // กติกาส่วนใหญ่ทดสอบโดยไม่เพิ่มกระสุนให้ทุกรอบ (ค่าเริ่มต้นของห้องจริงคือเปิด)
  game.updateSettings(players[0].id, { startBullets: 3, autoBullet: false, ...settings });
  game.start(players[0].id);
  for (const p of players) game.placeShips(p.id, FLEET);
  return { game, players };
}

function reveal(game) {
  let guard = 500;
  while (game.phase === 'reveal') {
    game.step();
    assert.ok(guard-- > 0, 'reveal ไม่จบ');
  }
}

const at = (player, ...cells) => cells.map((cell) => ({ target: player.id, cell }));

test('ตรวจการวางเรือ', () => {
  assert.ok(Rules.isValidFleet(FLEET));
  assert.ok(!Rules.isValidFleet(FLEET.slice(1)), 'เรือไม่ครบ');
  assert.ok(!Rules.isValidFleet([...FLEET.slice(0, 3), { size: 1, r: 0, c: 0, dir: 'h' }]), 'เรือทับกัน');
  assert.ok(!Rules.isValidFleet([{ size: 3, r: 0, c: 3, dir: 'h' }, ...FLEET.slice(1)]), 'ล้นกระดาน');
  assert.ok(!Rules.isValidFleet([...FLEET.slice(0, 3), { size: 2, r: 4, c: 0, dir: 'h' }]), 'ขนาดผิด');
  assert.ok(!Rules.isValidFleet(null));
  for (let i = 0; i < 2000; i++) assert.ok(Rules.isValidFleet(Rules.randomFleet()));
});

test('ยิงพลาด: กระสุนเป็นของเจ้าของกระดาน / ยิงโดน: กระสุนหายไป', () => {
  const { game, players: [a, b] } = setup();
  game.submit(a.id, at(b, 24, 0));
  assert.equal(game.phase, 'command', 'ต้องรอทุกคนส่งก่อน');
  game.submit(b.id, []);
  assert.equal(game.phase, 'reveal');
  reveal(game);
  assert.equal(a.bullets, 1);
  assert.equal(b.bullets, 4);
  assert.deepEqual(b.shots, { 24: 'miss', 0: 'hit' });
  assert.equal(game.phase, 'command');
  assert.equal(game.round, 2);
});

test('ช่องเดียวกันในรอบเดียว: นัดหลังนับว่าพลาด และไม่เปลี่ยนเครื่องหมายเดิม', () => {
  const { game, players: [a, b, c] } = setup(3);
  game.submit(a.id, at(c, 0));
  game.submit(b.id, at(c, 0));
  game.submit(c.id, []);
  reveal(game);
  assert.equal(c.shots[0], 'hit');
  assert.equal(c.bullets, 4);
  assert.equal(a.bullets, 2);
  assert.equal(b.bullets, 2);
});

test('เปิดคำสั่งทีละคน และคนเปิดก่อนหมุนเวียน', () => {
  const { game, players: [a, b] } = setup();
  game.submit(a.id, at(b, 24));
  game.submit(b.id, at(a, 24));
  game.step();
  assert.equal(game.current.shooterId, a.id);
  assert.deepEqual(b.shots, {}, 'จังหวะแรกยังแค่เปิดคำสั่ง');
  reveal(game);
  game.submit(a.id, at(b, 23));
  game.submit(b.id, at(a, 23));
  game.step();
  assert.equal(game.current.shooterId, b.id);
});

test('บอกลำดับผู้ยิงระหว่างเปิดคำสั่ง โดยไม่เผยช่องของคนที่ยังไม่ถึงคิว', () => {
  const { game, players: [a, b, c] } = setup(3);
  assert.equal(game.view(a.id).reveal, null);
  game.submit(a.id, at(b, 24));
  game.submit(b.id, []);
  game.submit(c.id, at(a, 17));
  game.step();
  const view = game.view(b.id);
  assert.deepEqual(view.reveal, { order: [a.id, c.id], waiting: [c.id] });
  assert.ok(!JSON.stringify(view).includes('"cell":17'));
  reveal(game);
  assert.equal(game.view(a.id).reveal, null);
});

test('คำสั่งยิงที่ผิดถูกปฏิเสธ', () => {
  const { game, players: [a, b] } = setup();
  assert.throws(() => game.submit(a.id, at(a, 0)), /เป้าหมาย/);
  assert.throws(() => game.submit(a.id, at(b, 25)), /ช่องยิง/);
  assert.throws(() => game.submit(a.id, at(b, 1.5)), /ช่องยิง/);
  assert.throws(() => game.submit(a.id, at(b, 1, 1)), /ซ้ำ/);
  assert.throws(() => game.submit(a.id, at(b, 1, 2, 3, 4)), /กระสุนไม่พอ/);
  assert.throws(() => game.submit(a.id, [null]), /เป้าหมาย/);
  assert.throws(() => game.submit(a.id, 'x'));
  game.submit(a.id, at(b, 24));
  assert.throws(() => game.submit(a.id, []), /ส่งคำสั่งไปแล้ว/);
  game.submit(b.id, []);
  reveal(game);
  assert.throws(() => game.submit(a.id, at(b, 24)), /ถูกยิงไปแล้ว/);
});

test('มุมมองผู้เล่นไม่เปิดเผยเรือและคำสั่งของคนอื่น', () => {
  const { game, players: [a, b] } = setup();
  game.submit(b.id, at(a, 7));
  const view = game.view(a.id);
  assert.equal(view.players.find((p) => p.id === b.id).ships.length, 0);
  assert.equal(view.players.find((p) => p.id === a.id).ships.length, 4);
  assert.deepEqual(view.myShots, []);
  const text = JSON.stringify(view);
  assert.ok(!text.includes(b.token) && !text.includes(a.token));
  assert.ok(!text.includes('"cell":7'));
});

test('เรือจมแล้วจึงเปิดให้เห็น', () => {
  const { game, players: [a, b] } = setup();
  game.submit(a.id, at(b, 10));
  game.submit(b.id, []);
  reveal(game);
  assert.deepEqual(game.view(a.id).players[1].ships, [FLEET[2]]);
});

test('จมครบทุกลำ = ตกรอบ คนสุดท้ายชนะ', () => {
  const { game, players: [a, b] } = setup(2, { startBullets: 10 });
  game.submit(a.id, at(b, ...SHIP_CELLS));
  game.submit(b.id, []);
  reveal(game);
  assert.equal(game.phase, 'over');
  assert.equal(game.winReason, 'last');
  assert.deepEqual(game.winnerIds, [a.id]);
  assert.equal(b.alive, false);
  assert.equal(game.view(b.id).players[0].ships.length, 4, 'จบเกมแล้วเปิดเรือทั้งหมด');
});

test('ยิงกระดานของคนที่เพิ่งตกรอบ กระสุนหายไป', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10 });
  game.submit(a.id, at(b, ...SHIP_CELLS));
  game.submit(b.id, []);
  game.submit(c.id, at(b, 24));
  reveal(game);
  assert.equal(b.alive, false);
  assert.equal(b.bullets, 0);
  assert.equal(c.bullets, 9);
  assert.equal(game.phase, 'command');
  assert.equal(b.submitted, true);
});

test('คนที่ตกรอบระหว่างเปิดคำสั่ง คำสั่งที่เขียนไว้ยังยิง', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10 });
  game.submit(a.id, at(b, ...SHIP_CELLS));
  game.submit(b.id, at(c, 0));
  game.submit(c.id, []);
  reveal(game);
  assert.equal(c.shots[0], 'hit');
});

test('กระสุนหมดทุกคน ตัดสินจากช่องเรือที่เหลือ', () => {
  const { game, players: [a, b] } = setup(2, { startBullets: 1 });
  game.submit(a.id, at(b, 0));
  game.submit(b.id, at(a, 1));
  reveal(game);
  assert.equal(game.phase, 'over');
  assert.equal(game.winReason, 'ammo');
  assert.deepEqual(game.winnerIds, [a.id, b.id]);
});

test('คนไม่มีกระสุนไม่ต้องส่งคำสั่ง', () => {
  const { game, players: [a, b] } = setup(2, { startBullets: 1 });
  game.submit(a.id, at(b, 24));
  game.submit(b.id, []);
  reveal(game);
  assert.equal(a.bullets, 0);
  assert.equal(a.submitted, true);
  game.submit(b.id, []);
  assert.equal(game.phase, 'reveal');
});

test('ไม่มีใครยิง 3 รอบติด เกมจบ', () => {
  const { game, players } = setup();
  for (let round = 0; round < 3; round++) {
    for (const p of players) game.submit(p.id, []);
    reveal(game);
  }
  assert.equal(game.phase, 'over');
  assert.equal(game.winReason, 'idle');
});

test('หมดเวลา: ใช้ช่องที่เลือกค้างไว้ / สุ่มวางเรือให้', () => {
  const { game, players: [a, b] } = setup();
  game.setDraft(a.id, at(b, 24));
  game.lockCommands();
  reveal(game);
  assert.equal(b.shots[24], 'miss');

  const other = new Game('AUTO');
  const host = other.addPlayer('x');
  other.addPlayer('y');
  other.start(host.id);
  other.autoPlace();
  assert.equal(other.phase, 'command');
  assert.ok(other.players.every((p) => Rules.isValidFleet(p.ships)));
});

test('ออกจากเกมกลางคัน', () => {
  const { game, players: [a, b, c] } = setup(3);
  game.submit(a.id, at(c, 24));
  game.submit(b.id, at(c, 23));
  game.removePlayer(c.id);
  assert.equal(game.phase, 'reveal', 'ไม่ต้องรอคนที่ออกแล้ว');
  reveal(game);
  assert.equal(a.bullets, 3, 'นัดที่เล็งคนที่ออกไม่ถูกใช้');
  game.removePlayer(b.id);
  assert.equal(game.phase, 'over');
  assert.deepEqual(game.winnerIds, [a.id]);
  game.removePlayer(999);
});

test('ออกระหว่างกำลังเปิดคำสั่ง', () => {
  const { game, players: [a, b, c] } = setup(3);
  game.submit(a.id, [...at(b, 24), ...at(c, 24)]);
  game.submit(b.id, at(c, 23));
  game.submit(c.id, []);
  game.step();
  game.removePlayer(b.id);
  reveal(game);
  assert.equal(c.shots[24], 'miss');
  assert.equal(c.shots[23], undefined);
  assert.equal(game.phase, 'command');
});

test('หัวห้อง ชื่อซ้ำ จำนวนคน และเล่นอีกรอบ', () => {
  const game = new Game('ROOM');
  const a = game.addPlayer('  เอ  ');
  assert.equal(a.name, 'เอ');
  assert.throws(() => game.start(a.id), /อย่างน้อย/);
  const b = game.addPlayer('เอ');
  assert.equal(b.name, 'เอ (2)');
  assert.throws(() => game.start(b.id), /หัวห้อง/);
  assert.throws(() => game.addPlayer('   '), /ชื่อ/);
  assert.throws(() => game.updateSettings(a.id, { startBullets: 99 }));
  for (let i = 0; i < 6; i++) game.addPlayer(`p${i}`);
  assert.throws(() => game.addPlayer('เกิน'), /ห้องเต็ม/);

  game.start(a.id);
  assert.throws(() => game.addPlayer('สาย'), /เริ่มเกมไปแล้ว/);
  game.autoPlace();
  for (const p of game.players.slice(1)) game.removePlayer(p.id);
  assert.equal(game.phase, 'over');
  game.rematch(a.id);
  assert.equal(game.phase, 'lobby');
  assert.equal(game.players.length, 1);
  assert.deepEqual(a.shots, {});

  game.removePlayer(a.id);
  assert.equal(game.hostId, null);
});

test('เพิ่มกระสุนทุกรอบ: เปิดเป็นค่าเริ่มต้น ปิดได้ และรับเฉพาะ true/false', () => {
  const game = new Game('ROOM');
  const a = game.addPlayer('a');
  assert.equal(game.settings.autoBullet, true);
  assert.equal(game.view(a.id).settings.autoBullet, true);
  assert.throws(() => game.updateSettings(a.id, { autoBullet: 'yes' }), /เพิ่มกระสุน/);
  game.updateSettings(a.id, { autoBullet: false });
  assert.equal(game.settings.autoBullet, false);
  game.updateSettings(a.id, { autoBullet: true });
  assert.equal(game.view(a.id).settings.autoBullet, true);
});

test('เพิ่มกระสุนทุกรอบ: ได้ตั้งแต่รอบที่ 2 และเกมไม่จบเพราะกระสุนหมด', () => {
  const { game, players: [a, b] } = setup(2, { startBullets: 1, autoBullet: true });
  assert.deepEqual([a.bullets, b.bullets], [1, 1], 'รอบแรกใช้กระสุนเริ่มต้น');
  assert.equal(game.lastEvent.refill, false);
  game.submit(a.id, at(b, 0));
  game.submit(b.id, at(a, 1)); // โดนทั้งคู่ กระสุนหายหมด
  reveal(game);
  assert.equal(game.phase, 'command');
  assert.equal(game.round, 2);
  assert.deepEqual([a.bullets, b.bullets], [1, 1]);
  assert.equal(game.lastEvent.refill, true);

  // กระสุนที่ไม่ได้ใช้สะสมต่อ
  game.submit(a.id, []);
  game.submit(b.id, []);
  reveal(game);
  assert.deepEqual([a.bullets, b.bullets], [2, 2]);

  // กติกาไม่มีใครยิง 3 รอบติดยังใช้ และรอบที่จบเกมไม่เพิ่มกระสุน
  for (let round = 0; round < 2; round++) {
    game.submit(a.id, []);
    game.submit(b.id, []);
    reveal(game);
  }
  assert.equal(game.winReason, 'idle');
  assert.deepEqual([a.bullets, b.bullets], [3, 3]);
});

test('เพิ่มกระสุนทุกรอบ: คนตกรอบไม่ได้กระสุน', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10, autoBullet: true });
  game.submit(a.id, at(c, ...SHIP_CELLS));
  game.submit(b.id, []);
  game.submit(c.id, []);
  reveal(game);
  assert.equal(c.alive, false);
  assert.equal(c.bullets, 0);
  assert.equal(b.bullets, 11);
});

test('จำลองเกมสุ่มแบบเพิ่มกระสุนทุกรอบ ต้องจบเสมอ', () => {
  for (let n = 0; n < 300; n++) {
    const count = 2 + (n % 7);
    const game = new Game('SIM');
    const players = Array.from({ length: count }, (_, i) => game.addPlayer(`s${i}`));
    game.updateSettings(players[0].id, { startBullets: 1, autoBullet: true });
    game.start(players[0].id);
    game.autoPlace();
    let rounds = 0;
    while (game.phase !== 'over') {
      assert.ok(++rounds < 500, 'เกมไม่จบ');
      for (const p of game.players.filter((x) => x.alive && !x.submitted)) {
        if (game.phase !== 'command') break;
        const options = game.players
          .filter((v) => v.alive && v !== p)
          .flatMap((v) => Array.from({ length: 25 }, (_, cell) => ({ target: v.id, cell })).filter((s) => !v.shots[s.cell]))
          .sort(() => Math.random() - 0.5);
        game.submit(p.id, options.slice(0, Math.floor(Math.random() * (p.bullets + 1))));
      }
      reveal(game);
    }
    assert.notEqual(game.winReason, 'ammo');
    assert.ok(game.winnerIds.length >= 1);
  }
});

const ALL_CELLS = Array.from({ length: 25 }, (_, cell) => cell);

/** ส่งคำสั่งตามลำดับที่กำหนด แล้วคืนชื่อผู้ยิงตามลำดับที่จะเปิด */
function orderOf(game, ...entries) {
  for (const [player, shots] of entries) game.submit(player.id, shots);
  return game.order.map((id) => game.player(id).name);
}

test('ลำดับการยิง: ค่าเริ่มต้นหมุนเวียน และรับเฉพาะค่าที่มี', () => {
  const game = new Game('ROOM');
  const a = game.addPlayer('a');
  assert.equal(game.settings.turnOrder, 'rotate');
  assert.throws(() => game.updateSettings(a.id, { turnOrder: 'random' }), /ลำดับการยิง/);
  game.updateSettings(a.id, { turnOrder: 'fastest' });
  assert.equal(game.view(a.id).settings.turnOrder, 'fastest');
});

test('หมุนเวียน: เวลากดส่งไม่มีผล และคนเริ่มเลื่อนไปคนถัดไปทุกรอบ', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10 });
  const expected = [['P1', 'P2', 'P3'], ['P2', 'P3', 'P1'], ['P3', 'P1', 'P2'], ['P1', 'P2', 'P3']];
  expected.forEach((order, round) => {
    assert.deepEqual(orderOf(game, [c, at(a, 20 + round)], [b, at(c, 20 + round)], [a, at(b, 20 + round)]), order);
    reveal(game);
  });
});

test('หมุนเวียน: มีคนตกรอบแล้วไม่มีใครได้เริ่มสองรอบติด', () => {
  const { game, players: [a, b, c, d] } = setup(4, { startBullets: 10, autoBullet: true });
  const starters = [];
  game.submit(a.id, at(b, ...SHIP_CELLS)); // B ตกรอบตั้งแต่รอบแรก
  for (const p of [b, c, d]) game.submit(p.id, []);
  reveal(game);
  assert.equal(b.alive, false);
  for (let round = 0; round < 5; round++) {
    starters.push(game.player(game.starterId).name);
    const alive = [a, c, d];
    alive.forEach((p, i) => game.submit(p.id, at(alive[(i + 1) % 3], 20 + round)));
    reveal(game);
  }
  assert.deepEqual(starters, ['P3', 'P4', 'P1', 'P3', 'P4']);
});

test('ส่งก่อนยิงก่อน: เรียงตามเวลาส่ง คนหมดเวลาต่อท้าย', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10, turnOrder: 'fastest' });
  assert.deepEqual(orderOf(game, [c, at(a, 20)], [a, at(b, 20)], [b, at(c, 20)]), ['P3', 'P1', 'P2']);
  reveal(game);

  // รอบ 2 (หมุนเวียนจะเริ่มที่ P2): P3 กดส่ง ที่เหลือหมดเวลา
  game.setDraft(a.id, at(b, 21));
  game.setDraft(b.id, at(c, 21));
  game.submit(c.id, at(a, 21));
  game.lockCommands();
  assert.deepEqual(game.order, [c.id, b.id, a.id]);
  reveal(game);

  // คนที่ส่งว่างไม่อยู่ในลำดับ และลำดับของรอบก่อนไม่ค้าง
  assert.deepEqual(orderOf(game, [b, at(a, 22)], [c, []], [a, at(b, 22)]), ['P2', 'P1']);
});

test('เล็งครบทุกช่อง: ระเบิดทั้งกระดานในจังหวะเดียว แล้วจังหวะถัดไปจึงจบเกม', () => {
  const { game, players: [a, b] } = setup();
  a.bullets = 25;
  game.submit(a.id, at(b, ...ALL_CELLS));
  game.submit(b.id, []);
  game.step();
  assert.equal(game.lastEvent.type, 'open');
  game.step();
  assert.deepEqual([game.lastEvent.type, game.lastEvent.target, game.lastEvent.count], ['wipe', b.id, 25]);
  assert.equal(game.phase, 'reveal', 'ยังไม่จบ ให้เห็นระเบิดก่อน');
  assert.equal(b.alive, false);
  assert.deepEqual([a.bullets, b.bullets], [0, 0]);
  assert.ok(ALL_CELLS.every((cell) => b.shots[cell]));
  game.step();
  assert.equal(game.phase, 'over');
  assert.deepEqual(game.winnerIds, [a.id]);
});

test('เล็งครบรวมช่องที่ยิงไปแล้วก็ระเบิด / ขาดหนึ่งช่องยังยิงทีละนัด', () => {
  const full = setup(2, { startBullets: 10 });
  const [a, b] = full.players;
  for (const cell of ALL_CELLS.slice(10)) b.shots[cell] = SHIP_CELLS.includes(cell) ? 'hit' : 'miss';
  full.game.submit(a.id, at(b, ...ALL_CELLS.slice(0, 10)));
  full.game.submit(b.id, []);
  full.game.step();
  full.game.step();
  assert.equal(full.game.lastEvent.type, 'wipe');

  const partial = setup(2);
  const [c, d] = partial.players;
  c.bullets = 24;
  partial.game.submit(c.id, at(d, ...ALL_CELLS.slice(0, 24)));
  partial.game.submit(d.id, []);
  partial.game.step();
  partial.game.step();
  assert.equal(partial.game.lastEvent.type, 'shot');
});

test('ระเบิดแล้วนัดของคนที่ยังไม่ถึงคิวถูกใช้ไปด้วย และคำสั่งของคนที่ระเบิดยังยิง', () => {
  const { game, players: [a, b, c] } = setup(3);
  a.bullets = 25;
  game.submit(a.id, at(b, ...ALL_CELLS));
  game.submit(b.id, at(c, 24));
  game.submit(c.id, [...at(b, 0), ...at(a, 24)]);
  game.step();
  game.step();
  assert.equal(game.lastEvent.type, 'wipe');
  assert.equal(c.bullets, 2, 'นัดของ C ที่เล็ง B ถูกใช้ไปแล้ว');
  reveal(game);
  assert.equal(c.shots[24], 'miss', 'คำสั่งของ B ยังยิง');
  assert.equal(a.shots[24], 'miss');
  assert.equal(b.bullets, 0);
  assert.equal(game.log.filter((e) => e.type === 'shot' && e.target === b.id).length, 0, 'ไม่ยิงใส่กระดานที่ระเบิดทีละนัด');
});

test('กระดานอื่นที่ต้องตกรอบก่อนในคำสั่งเดียวกัน ยังตกรอบก่อน', () => {
  const { game, players: [a, b, c] } = setup(3);
  a.bullets = 40;
  game.submit(a.id, [...at(c, ...SHIP_CELLS), ...at(b, ...ALL_CELLS)]);
  game.submit(b.id, []);
  game.submit(c.id, []);
  reveal(game);
  const order = game.log.filter((e) => e.eliminated || e.type === 'wipe').map((e) => e.target);
  assert.deepEqual(order, [c.id, b.id]);
  assert.deepEqual(game.winnerIds, [a.id]);
});

test('จำลองเกมสุ่ม: ผลเมื่อระเบิดกระดานต้องตรงกับยิงทีละนัด', () => {
  let wipes = 0;
  for (let n = 0; n < 600; n++) {
    let seed = n + 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const count = 2 + (n % 4);
    const build = () => {
      const game = new Game('SIM');
      for (let i = 0; i < count; i++) game.addPlayer(`s${i}`);
      game.updateSettings(1, { startBullets: 10, autoBullet: true });
      game.start(1);
      for (const p of game.players) game.placeShips(p.id, FLEET);
      return game;
    };
    const fast = build();
    const slow = build();
    slow.findCoveredBoard = () => null;
    // กระดานที่ตกรอบแล้วไม่เทียบเครื่องหมาย (ระเบิดทำเครื่องหมายครบ ส่วนการข้ามนัดไม่ทำ)
    const summary = (g) => g.players.map((p) => [p.alive, p.bullets, p.score, p.alive ? p.shots : null]);

    for (let round = 0; fast.phase !== 'over'; round++) {
      assert.ok(round < 500, 'เกมไม่จบ');
      for (const p of fast.players.filter((x) => x.alive && !x.submitted)) {
        if (fast.phase !== 'command') break;
        // ส่วนใหญ่ทุ่มใส่กระดานเดียว บางครั้งกระจายหลายกระดาน
        const victims = fast.players.filter((v) => v.alive && v !== p);
        const focus = victims[Math.floor(random() * victims.length)];
        const shots = (random() < 0.7 ? [focus] : victims)
          .flatMap((v) => ALL_CELLS.filter((cell) => !v.shots[cell]).map((cell) => ({ target: v.id, cell })))
          .map((shot) => [random(), shot])
          .sort((x, y) => x[0] - y[0])
          .map(([, shot]) => shot)
          .slice(0, p.bullets);
        slow.submit(p.id, shots);
        fast.submit(p.id, shots);
      }
      while (fast.phase === 'reveal') {
        fast.step();
        if (fast.lastEvent.type === 'wipe') wipes++;
      }
      reveal(slow);
      assert.equal(fast.phase, slow.phase, `เกม ${n} รอบ ${round}`);
      if (fast.phase !== 'over') assert.deepEqual(summary(fast), summary(slow), `เกม ${n} รอบ ${round}`);
    }
    assert.deepEqual([fast.winnerIds, fast.winReason], [slow.winnerIds, slow.winReason], `เกม ${n}`);
    assert.deepEqual(fast.players.map((p) => p.alive), slow.players.map((p) => p.alive), `เกม ${n}`);
  }
  assert.ok(wipes > 100, `ระเบิดน้อยเกินไปจนตรวจไม่ได้ (${wipes})`);
});

test('กระดานตกรอบแล้ว ข้ามนัดที่ยังรอยิงใส่กระดานนั้น', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10 });
  game.submit(a.id, [...at(b, ...SHIP_CELLS), ...at(b, 24), ...at(c, 24)]); // นัดหลังเรือจมครบต้องถูกข้าม
  game.submit(b.id, []);
  game.submit(c.id, [...at(b, 20, 21), ...at(a, 24)]);
  reveal(game);

  const shots = game.log.filter((e) => e.type === 'shot');
  const killed = shots.findIndex((e) => e.eliminated);
  assert.equal(shots[killed].skipped, 3, 'ของ A หนึ่งนัด และของ C สองนัด');
  assert.ok(shots.slice(killed + 1).every((e) => e.target !== b.id));
  assert.equal(b.shots[24], undefined);
  assert.equal(b.shots[20], undefined);
  assert.equal(c.shots[24], 'miss', 'นัดใส่คนอื่นยังยิงตามปกติ');
  assert.equal(a.shots[24], 'miss');
  assert.equal(a.bullets, 10 - 9 + 1); // ใช้ 9 นัด ได้คืน 1 จากที่ C ยิงพลาด
  assert.equal(c.bullets, 10 - 3 + 1);
});

test('คิวที่เหลือแต่นัดใส่กระดานที่ตกรอบ ถูกข้ามไปทั้งคิว', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10 });
  game.submit(a.id, at(b, ...SHIP_CELLS));
  game.submit(b.id, []);
  game.submit(c.id, at(b, 24));
  reveal(game);
  assert.deepEqual(game.log.filter((e) => e.type === 'open').map((e) => e.shooterId), [a.id]);
  assert.equal(c.bullets, 9);
  assert.equal(game.phase, 'command');
});

/** เกมเปิดลูกเล่นสละยาน โดยยานใหญ่ของ B (ช่อง 0-2) โดนแล้ว 2 ช่อง */
function escapeSetup(settings = {}) {
  const result = setup(2, { startBullets: 10, shipEscape: true, ...settings });
  Object.assign(result.players[1].shots, { 0: 'hit', 1: 'hit' });
  return result;
}

test('สละยาน: ช่องที่เหลือหนีไปที่ใหม่ จ่าย 4 นัด จำนวนช่องยานเท่าเดิม', () => {
  const { game, players: [a, b] } = escapeSetup();
  game.escape(b.id, 24);
  assert.equal(b.bullets, 6);
  assert.equal(game.shipCellsLeft(b), 5);
  assert.throws(() => game.escape(b.id, 23), /โดน 2 ช่อง/, 'ใช้ได้ครั้งเดียว');

  // นัดที่เล็งช่องเดิมพลาด ยานที่หนีไปต้องยิงช่องใหม่จึงโดน
  game.submit(a.id, at(b, 2, 24));
  game.submit(b.id, []);
  reveal(game);
  assert.deepEqual([b.shots[2], b.shots[24]], ['miss', 'hit']);
  assert.equal(b.alive, true);
  game.submit(a.id, at(b, ...SHIP_CELLS.filter((cell) => cell > 2)));
  game.submit(b.id, []);
  reveal(game);
  assert.equal(b.alive, false, 'ตกรอบเมื่อยานทุกลำรวมลำที่หนีจมครบ');
});

test('สละยาน: เงื่อนไขที่ใช้ไม่ได้', () => {
  const off = escapeSetup({ shipEscape: false });
  assert.throws(() => off.game.escape(off.players[1].id, 24), /ไม่ได้เปิด/);

  const { game, players: [a, b] } = escapeSetup();
  assert.throws(() => game.escape(a.id, 24), /โดน 2 ช่อง/, 'ยังไม่โดน');
  for (const cell of [0, 2, SHIP_CELLS[3], -1, 25, 1.5, '24', undefined]) {
    assert.throws(() => game.escape(b.id, cell), /ช่องนี้ไม่ได้/, `ช่อง ${cell}`);
  }
  b.shots[24] = 'miss';
  assert.throws(() => game.escape(b.id, 24), /ช่องนี้ไม่ได้/, 'ช่องที่ถูกยิงแล้ว');
  b.shots[2] = 'hit';
  assert.throws(() => game.escape(b.id, 23), /โดน 2 ช่อง/, 'ยานใหญ่จมแล้ว');
  delete b.shots[2];
  b.bullets = 3;
  assert.throws(() => game.escape(b.id, 23), /กระสุน/);
  b.bullets = 10;
  game.submit(b.id, []);
  assert.throws(() => game.escape(b.id, 23), /ส่งคำสั่ง/);
  game.submit(a.id, at(b, 20));
  assert.throws(() => game.escape(b.id, 23), /ช่วงวางคำสั่ง/);
  assert.throws(() => game.updateSettings(a.id, { shipEscape: true }), /ห้องรอ/);
});

test('สละยาน: คนอื่นรู้ตอนเปิดคำสั่ง และไม่เห็นตำแหน่ง', () => {
  const { game, players: [a, b] } = escapeSetup();
  const seen = () => game.view(a.id).players[1];
  game.escape(b.id, 24);
  assert.deepEqual([seen().bullets, seen().escaped, seen().ships.length], [10, false, 0]);
  assert.ok(!game.view(a.id).log.some((e) => e.type === 'escape'));
  assert.deepEqual([game.view(b.id).players[1].bullets, game.view(b.id).players[1].escaped], [6, true]);

  game.submit(a.id, at(b, 20));
  game.submit(b.id, []);
  assert.ok(game.view(a.id).log.some((e) => e.type === 'escape' && e.playerId === b.id));
  assert.deepEqual([seen().bullets, seen().escaped], [6, true]);
  assert.deepEqual(seen().ships, [], 'ซากยานและยานที่หนีไม่ถูกส่งให้คนอื่น');
  assert.ok(!JSON.stringify(game.view(a.id)).includes('gone'));
  reveal(game);
  assert.equal(seen().escaped, true);
});

test('สละยาน: คำสั่งที่ร่างไว้ถูกตัดตามกระสุน และกระสุนหมดจะส่งให้เอง', () => {
  const { game, players: [a, b] } = escapeSetup();
  b.bullets = 6;
  game.setDraft(b.id, at(a, 20, 21, 22, 23, 24));
  game.escape(b.id, 24);
  assert.deepEqual(b.draft.map((s) => s.cell), [20, 21]);
  assert.equal(b.submitted, false);

  const broke = escapeSetup();
  broke.players[1].bullets = 4;
  broke.game.escape(broke.players[1].id, 24);
  assert.equal(broke.players[1].submitted, true);
  broke.game.submit(broke.players[0].id, []);
  assert.equal(broke.game.phase, 'reveal');
});

test('สละยาน: บอทใช้ได้ และเกมที่มีแต่บอทจบเสมอ', () => {
  let escapes = 0;
  for (let n = 0; n < 150; n++) {
    let seed = n + 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const game = new Game('SIM', { random });
    const host = game.addPlayer('h');
    for (let i = 0; i < 1 + (n % 4); i++) game.addBot(host.id, i % 2 ? 'easy' : 'hard');
    Object.assign(host, { isBot: true, level: 'hard' });
    game.updateSettings(host.id, { shipEscape: true, autoBullet: n % 2 === 0 });
    game.start(host.id);
    game.autoPlace();
    for (let guard = 0; game.phase !== 'over'; guard++) {
      assert.ok(guard < 5000, 'เกมไม่จบ');
      if (game.phase === 'reveal') { game.step(); continue; }
      const bot = game.pendingBots()[0];
      // ช่องที่มียานจริงและยังไม่ถูกยิง บอทต้องคิดว่ามีโอกาสโดนเสมอ
      const view = game.view(bot.id);
      // ยกเว้นกระดานที่เพิ่งสละยานในรอบนี้ ซึ่งยังเป็นความลับอยู่
      const known = (p) => p.id !== bot.id && p.alive && game.player(p.id).escapedRound !== game.round;
      for (const enemy of view.players.filter(known)) {
        const chances = Bot.hitChances(enemy);
        for (const cell of game.player(enemy.id).ships.flatMap(Rules.liveCells)) {
          if (!enemy.shots[cell]) assert.ok(chances[cell] > 0, `เกม ${n} ช่อง ${cell} โอกาสเป็นศูนย์`);
        }
      }
      game.botAct(bot.id);
    }
    escapes += game.players.filter((p) => p.escapedRound !== null).length;
  }
  assert.ok(escapes > 50, `บอทใช้น้อยเกินไป (${escapes})`);
});

const [SHIELD, NUKE, RADAR] = ['shield', 'nuke', 'radar'].map((type) => Rules.ITEMS[type].cost);

/** เกมเปิดไอเทมครบทุกชนิด */
const itemSetup = (count = 2, settings = {}) => setup(count, {
  startBullets: 10, itemShield: true, itemNuke: true, itemRadar: true, ...settings,
});

test('ไอเทม: ปิดเป็นค่าเริ่มต้น เปิดแยกทีละชนิด และรับเฉพาะ true/false', () => {
  const { game, players: [a, b] } = setup(2, { startBullets: 10 });
  assert.deepEqual([game.settings.itemShield, game.settings.itemNuke, game.settings.itemRadar], [false, false, false]);
  for (const type of ['shield', 'nuke', 'radar']) {
    assert.throws(() => game.useItem(a.id, type, { target: b.id, cell: 0 }), /ไม่ได้เปิด/);
  }
  const only = setup(2, { startBullets: 10, itemRadar: true });
  assert.throws(() => only.game.useItem(only.players[0].id, 'shield'), /ไม่ได้เปิด/);
  only.game.useItem(only.players[0].id, 'radar', { target: only.players[1].id, cell: 0 });

  const lobby = new Game('L');
  const host = lobby.addPlayer('h');
  assert.throws(() => lobby.updateSettings(host.id, { itemNuke: 'yes' }), /ไอเทม/);
});

test('ไอเทม: เงื่อนไขที่ใช้ไม่ได้', () => {
  const { game, players: [a, b] } = itemSetup();
  const use = (type, options) => () => game.useItem(a.id, type, options);
  assert.throws(use('laser'), /ไม่รู้จัก/);
  assert.throws(use('__proto__'), /ไม่รู้จัก/);
  for (const target of [a.id, 99, undefined]) assert.throws(use('nuke', { target, cell: 0 }), /เป้าหมาย/);
  for (const cell of [-1, 25, 1.5, '0', undefined]) assert.throws(use('radar', { target: b.id, cell }), /ช่องไม่ถูกต้อง/);
  b.shots[0] = 'miss';
  assert.throws(use('nuke', { target: b.id, cell: 0 }), /ถูกยิงไปแล้ว/);
  for (const cell of [1, 5, 6]) b.shots[cell] = 'miss';
  assert.throws(use('radar', { target: b.id, cell: 0 }), /ถูกยิงครบ/);
  a.bullets = RADAR - 1;
  assert.throws(use('radar', { target: b.id, cell: 12 }), /กระสุน/);
  a.bullets = SHIELD - 1;
  assert.throws(use('shield'), /กระสุน/);
  assert.equal(a.bullets, SHIELD - 1, 'ใช้ไม่สำเร็จต้องไม่เสียกระสุน');
  game.useItem(a.id, 'radar', { target: b.id, cell: 12 });
  assert.throws(use('radar', { target: b.id, cell: 18 }), /รอบละ 1/);
  game.submit(a.id, []);
  assert.throws(() => game.useItem(a.id, 'nuke', { target: b.id, cell: 12 }), /ส่งคำสั่ง/);
  game.submit(b.id, at(a, 24));
  assert.throws(() => game.useItem(a.id, 'shield'), /ช่วงวางคำสั่ง/);
  reveal(game);
  a.bullets = 10;
  game.useItem(a.id, 'shield'); // รอบใหม่ใช้ไอเทมได้อีก
});

test('โล่: ใช้ได้คนละครั้งต่อเกม ไอเทมอื่นซื้อซ้ำได้ เริ่มเกมใหม่ได้คืน', () => {
  const { game, players: [a, b] } = itemSetup();
  const nextRound = () => {
    for (const p of game.players) if (!p.submitted) game.submit(p.id, []);
    reveal(game);
    for (const p of game.players) p.bullets = 10;
  };
  game.useItem(a.id, 'shield');
  assert.deepEqual(game.view(a.id).myUsedUp, ['shield']);
  assert.deepEqual([game.view(b.id).myUsedUp, game.view(null).myUsedUp], [[], []], 'คนอื่นไม่เห็นรายการของเรา');
  game.useItem(b.id, 'radar', { target: a.id, cell: 0 });
  nextRound();

  assert.throws(() => game.useItem(a.id, 'shield'), /เกมละ 1 ครั้ง/);
  assert.deepEqual([a.bullets, a.item], [10, null], 'ใช้ไม่สำเร็จต้องไม่เสียกระสุน');
  game.useItem(b.id, 'radar', { target: a.id, cell: 0 }); // เรดาร์ซื้อซ้ำได้
  game.useItem(a.id, 'nuke', { target: b.id, cell: 24 });
  nextRound();
  game.useItem(a.id, 'nuke', { target: b.id, cell: 23 }); // ทำลายล้างซื้อซ้ำได้
  game.useItem(b.id, 'shield'); // ของ B ยังไม่เคยใช้

  game.finish([a.id], 'last');
  game.rematch(a.id);
  game.start(a.id);
  for (const p of game.players) game.placeShips(p.id, FLEET);
  assert.deepEqual(game.view(a.id).myUsedUp, []);
  game.useItem(a.id, 'shield');
});

test('เรดาร์: บอกแค่มีหรือไม่มียาน รู้ทันที และเห็นคนเดียว', () => {
  const { game, players: [a, b, c] } = itemSetup(3);
  game.useItem(a.id, 'radar', { target: b.id, cell: 24 }); // กดมุมขวาล่าง กรอบเลื่อนเข้ามาที่ D4
  assert.deepEqual(a.scans, [{ target: b.id, cell: 18, cells: [18, 19, 23, 24], found: false, round: 1 }]);
  assert.equal(a.bullets, 10 - RADAR);
  assert.deepEqual(game.view(a.id).myScans, a.scans);
  assert.deepEqual(game.view(b.id).myScans, []);
  const seen = () => game.view(b.id).players[0];
  assert.deepEqual([seen().bullets, seen().item], [10, null], 'คนอื่นยังไม่รู้');
  assert.ok(!game.view(b.id).log.some((e) => e.type === 'item'));
  assert.deepEqual(game.view(a.id).players[0].item, { type: 'radar', target: b.id, cell: 18 });

  game.submit(a.id, []);
  game.submit(b.id, []);
  game.submit(c.id, []);
  assert.deepEqual([seen().bullets, seen().item], [10 - RADAR, { type: 'radar' }]);
  const event = game.view(b.id).log.find((e) => e.type === 'item');
  assert.deepEqual(Object.keys(event).sort(), ['item', 'names', 'playerId', 'seq', 'type'], 'ไม่บอกเป้าและผล');
  reveal(game);

  // รอบต่อมาพบยาน และช่องที่โดนแล้วไม่นับว่าพบ
  game.useItem(c.id, 'radar', { target: b.id, cell: 0 });
  assert.equal(c.scans[0].found, true);
  for (const cell of [1, 2, 6]) b.shots[cell] = 'hit';
  game.useItem(a.id, 'radar', { target: b.id, cell: 1 });
  assert.deepEqual(a.scans[1], { target: b.id, cell: 1, cells: [7], found: false, round: 2 });
});

test('กระสุนทำลายล้าง: โดนนัดเดียวยานจมทั้งลำ ยิงเป็นนัดสุดท้ายของคนซื้อ', () => {
  const { game, players: [a, b] } = itemSetup();
  game.setDraft(a.id, at(b, 1, 24));
  game.useItem(a.id, 'nuke', { target: b.id, cell: 1 });
  assert.equal(a.bullets, 10 - NUKE);
  assert.deepEqual(a.draft.map((s) => s.cell), [24], 'ช่องซ้ำกับทำลายล้างถูกตัดออก');
  assert.throws(() => game.setDraft(a.id, at(b, 1)), /ทำลายล้าง/);
  assert.equal(game.view(b.id).players[0].item, null);

  game.submit(a.id, at(b, 24));
  game.submit(b.id, []);
  game.step(); // เปิดคำสั่ง
  assert.deepEqual(game.current.pending, [{ target: b.id, cell: 24 }, { target: b.id, cell: 1, nuke: true }]);
  game.step();
  game.step();
  const event = game.lastEvent;
  assert.deepEqual([event.nuke, event.result, event.sunk, event.cells], [true, 'hit', 3, [1, 0, 2]]);
  assert.deepEqual([b.shots[0], b.shots[1], b.shots[2]], ['hit', 'hit', 'hit']);
  assert.equal(a.bullets, 10 - NUKE - 1, 'นัดธรรมดาหัก 1 ส่วนทำลายล้างจ่ายไปแล้ว');
  assert.deepEqual(game.view(a.id).players[1].ships, [FLEET[0]], 'ยานที่จมเปิดให้เห็น');
});

test('กระสุนทำลายล้าง: พลาดแล้วเจ้าของกระดานได้ 1 นัด และใช้กระสุนหมดก็ยังยิง', () => {
  const { game, players: [a, b] } = itemSetup(2, { startBullets: NUKE });
  game.useItem(a.id, 'nuke', { target: b.id, cell: 24 });
  assert.equal(a.submitted, true, 'กระสุนหมด ระบบส่งให้เอง');
  game.submit(b.id, []);
  assert.equal(game.idleRounds, 0, 'นับว่ามีการยิง');
  reveal(game);
  assert.equal(b.shots[24], 'miss');
  assert.deepEqual([a.bullets, b.bullets], [0, NUKE + 1]);
});

test('กระสุนทำลายล้าง: ยานลำเดียวกันที่คนยิงทีหลังเล็งไว้ นับเป็นช่องซ้ำ', () => {
  const { game, players: [a, b, c] } = itemSetup(3);
  game.useItem(a.id, 'nuke', { target: c.id, cell: 0 });
  game.submit(a.id, []);
  game.submit(b.id, at(c, 2));
  game.submit(c.id, []);
  reveal(game);
  assert.equal(c.bullets, 11);
  assert.equal(b.bullets, 9);
});

test('โล่: กันทุกนัดในรอบนั้น กระสุนเป็นของเจ้าของโล่ และช่องยังยิงใหม่ได้', () => {
  const { game, players: [a, b] } = itemSetup();
  game.useItem(b.id, 'shield');
  assert.equal(b.bullets, 10 - SHIELD);
  assert.deepEqual([game.view(a.id).players[1].bullets, game.view(a.id).players[1].item], [10, null]);
  game.useItem(a.id, 'nuke', { target: b.id, cell: 0 });
  game.submit(a.id, at(b, 3, 24));
  game.submit(b.id, []);
  assert.deepEqual(game.view(a.id).players[1].item, { type: 'shield' });
  reveal(game);
  const shots = game.log.filter((e) => e.type === 'shot');
  assert.deepEqual(shots.map((e) => e.result), ['blocked', 'blocked', 'blocked']);
  assert.deepEqual(b.shots, {});
  assert.ok(shots.every((e) => e.transferred));
  // A จ่ายค่าทำลายล้างและยิง 2 นัด ส่วน B จ่ายค่าโล่ แล้วได้ 3 นัดที่กันไว้ (ทำลายล้างนับ 1 นัด)
  assert.deepEqual([a.bullets, b.bullets], [10 - NUKE - 2, 10 - SHIELD + 3]);

  // รอบถัดไปโล่หมดแล้ว
  assert.equal(b.item, null);
  game.submit(a.id, at(b, 0));
  game.submit(b.id, []);
  reveal(game);
  assert.equal(b.shots[0], 'hit');
});

test('โล่: กระดานที่เล็งครบทุกช่องแต่มีโล่ ไม่ระเบิด', () => {
  const { game, players: [a, b] } = itemSetup(2, { startBullets: 10 });
  a.bullets = 25;
  game.useItem(b.id, 'shield');
  game.submit(a.id, at(b, ...ALL_CELLS));
  game.submit(b.id, []);
  reveal(game);
  assert.equal(b.alive, true);
  assert.deepEqual(b.shots, {});
  assert.deepEqual([a.bullets, b.bullets], [0, 10 - SHIELD + ALL_CELLS.length]);
  assert.ok(!game.log.some((e) => e.type === 'wipe'));
});

test('คะแนน: ยิงโดนช่องละ 1 พลาด ช่องซ้ำ และโดนโล่ไม่ได้ เริ่มเกมใหม่นับใหม่', () => {
  const { game, players: [a, b, c] } = itemSetup(3);
  game.submit(a.id, at(c, 0, 24)); // โดน 1 พลาด 1
  game.submit(b.id, at(c, 0)); // ช่องซ้ำ
  game.submit(c.id, at(a, 0, 1));
  reveal(game);
  assert.deepEqual([a.score, b.score, c.score], [1, 0, 2]);
  assert.deepEqual(game.view(b.id).players.map((p) => p.score), [1, 0, 2]);
  assert.deepEqual(game.log.filter((e) => e.points).map((e) => e.points), [1, 1, 1]);

  game.useItem(a.id, 'shield');
  game.submit(a.id, []);
  game.submit(b.id, at(a, 5));
  game.submit(c.id, []);
  reveal(game);
  assert.equal(b.score, 0);

  game.finish([a.id], 'last');
  assert.equal(game.view(a.id).players[2].score, 2, 'จบเกมแล้วยังเห็นคะแนน');
  game.rematch(a.id);
  assert.deepEqual(game.players.map((p) => p.score), [0, 0, 0]);
});

test('คะแนน: กระสุนทำลายล้างได้ตามจำนวนช่องที่ทำลาย', () => {
  const { game, players: [a, b] } = itemSetup();
  b.shots[0] = 'hit'; // ยานใหญ่โดนไปแล้ว 1 ช่อง เหลือให้ทำลาย 2 ช่อง
  game.useItem(a.id, 'nuke', { target: b.id, cell: 1 });
  game.submit(a.id, []);
  game.submit(b.id, []);
  reveal(game);
  assert.equal(a.score, 2);
  game.useItem(b.id, 'nuke', { target: a.id, cell: 0 }); // ยังไม่โดนเลย ได้ครบ 3
  game.submit(b.id, []);
  game.submit(a.id, []);
  reveal(game);
  assert.equal(b.score, 3);
  a.bullets = 10;
  game.useItem(a.id, 'nuke', { target: b.id, cell: 24 }); // พลาด
  game.submit(a.id, []);
  game.submit(b.id, []);
  reveal(game);
  assert.equal(a.score, 2);
});

test('คะแนน: ระเบิดทั้งกระดาน คนยิงแต่ละคนได้ตามช่องที่โดนของตัวเอง', () => {
  const { game, players: [a, b, c] } = setup(3, { startBullets: 10 });
  // ช่อง 10-24 ของ B เปิดแล้ว เหลือช่องยานอีก 5 ช่องใน 10 ช่องแรก
  for (const cell of ALL_CELLS.slice(10)) b.shots[cell] = SHIP_CELLS.includes(cell) ? 'hit' : 'miss';
  a.bullets = 25;
  game.submit(a.id, at(b, ...ALL_CELLS.slice(0, 10)));
  game.submit(b.id, []);
  game.submit(c.id, at(b, 0, 9)); // คิวหลัง: ช่องเดียวกัน ไม่ได้คะแนน
  reveal(game);
  const wipe = game.log.find((e) => e.type === 'wipe');
  assert.deepEqual(wipe.gains, [{ playerId: a.id, points: 5 }]);
  assert.deepEqual([a.score, c.score], [5, 0]);
});

test('คนหลุด: คนตัดสินใจคือหัวห้อง ถัดไปตามที่นั่งถ้าหัวห้องหลุด และถามเมื่อครบเวลาเท่านั้น', () => {
  let clock = 1000;
  const game = new Game('AWAY', { now: () => clock });
  const [a, b, c] = ['A', 'B', 'C'].map((name) => game.addPlayer(name));
  assert.equal(game.decider(), a.id);
  game.setConnected(c.id, false);
  game.markOverdue(c.id);
  clock += 125_000;
  assert.deepEqual(game.view(a.id).askKick, [{ id: c.id, minutes: 2 }]);
  assert.deepEqual(game.view(b.id).askKick, []);
  game.setConnected(a.id, false);
  assert.equal(game.decider(), b.id);
  assert.deepEqual(game.view(b.id).askKick.map((p) => p.id), [c.id]);
  assert.throws(() => game.resolveAbsent(a.id, c.id, true), /หัวห้อง/);
  game.resolveAbsent(b.id, c.id, false);
  assert.deepEqual(game.view(b.id).askKick, []);
  assert.throws(() => game.resolveAbsent(b.id, c.id, true), /มีคำตอบไปแล้ว/);
  game.markOverdue(c.id);
  game.setConnected(c.id, true);
  assert.equal(c.overdue, false, 'กลับมาแล้วคำถามหายไป');
  game.markOverdue(c.id);
  assert.equal(c.overdue, false, 'คนออนไลน์ไม่ถูกถาม');

  // หัวห้องย้ายให้คนถัดไปตามที่นั่ง ไม่ใช่คนแรกของห้อง
  game.setConnected(a.id, true);
  game.hostId = b.id;
  game.setConnected(b.id, false);
  game.ensureHost();
  assert.equal(game.hostId, c.id);
});

test('จำลองเกมสุ่มแบบมีไอเทม: ผลเมื่อระเบิดกระดานต้องตรงกับยิงทีละนัด', () => {
  let wipes = 0;
  const used = { shield: 0, nuke: 0, radar: 0 };
  for (let n = 0; n < 900; n++) {
    let seed = n + 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pickFrom = (list) => list[Math.floor(random() * list.length)];
    const count = 2 + (n % 4);
    const build = () => {
      const game = new Game('SIM');
      for (let i = 0; i < count; i++) game.addPlayer(`s${i}`);
      game.updateSettings(1, { startBullets: 10, autoBullet: true, itemShield: true, itemNuke: true, itemRadar: true });
      game.start(1);
      for (const p of game.players) game.placeShips(p.id, FLEET);
      return game;
    };
    const fast = build();
    const slow = build();
    slow.findCoveredBoard = () => null;
    const summary = (g) => g.players.map((p) => [p.alive, p.bullets, p.score, p.alive ? p.shots : null]);

    for (let round = 0; fast.phase !== 'over'; round++) {
      assert.ok(round < 500, `เกม ${n} ไม่จบ`);
      for (const p of fast.players.filter((x) => x.alive && !x.submitted)) {
        if (fast.phase !== 'command') break;
        const victims = fast.players.filter((v) => v.alive && v !== p);
        const type = pickFrom(['shield', 'nuke', 'radar', null]);
        if (type && !p.usedUp.includes(type) && p.bullets >= Rules.ITEMS[type].cost) {
          const victim = pickFrom(victims);
          const cell = pickFrom(ALL_CELLS.filter((c) => !victim.shots[c]));
          for (const game of [slow, fast]) game.useItem(p.id, type, { target: victim.id, cell });
          used[type]++;
        }
        if (p.submitted || fast.phase !== 'command') continue;
        const focus = pickFrom(victims);
        const nuked = (s) => p.item?.type === 'nuke' && p.item.target === s.target && p.item.cell === s.cell;
        const shots = (random() < 0.7 ? [focus] : victims)
          .flatMap((v) => ALL_CELLS.filter((cell) => !v.shots[cell]).map((cell) => ({ target: v.id, cell })))
          .filter((s) => !nuked(s))
          .map((shot) => [random(), shot])
          .sort((x, y) => x[0] - y[0])
          .map(([, shot]) => shot)
          .slice(0, p.bullets);
        slow.submit(p.id, shots);
        fast.submit(p.id, shots);
      }
      while (fast.phase === 'reveal') {
        fast.step();
        if (fast.lastEvent.type === 'wipe') wipes++;
      }
      reveal(slow);
      assert.equal(fast.phase, slow.phase, `เกม ${n} รอบ ${round}`);
      assert.ok(fast.players.every((p) => p.bullets >= 0));
      if (fast.phase !== 'over') assert.deepEqual(summary(fast), summary(slow), `เกม ${n} รอบ ${round}`);
    }
    assert.deepEqual([fast.winnerIds, fast.winReason], [slow.winnerIds, slow.winReason], `เกม ${n}`);
    assert.deepEqual(fast.players.map((p) => p.alive), slow.players.map((p) => p.alive), `เกม ${n}`);
  }
  assert.ok(wipes > 100, `ระเบิดน้อยเกินไปจนตรวจไม่ได้ (${wipes})`);
  assert.ok(Object.values(used).every((times) => times > 100), `ใช้ไอเทมน้อยเกินไป ${JSON.stringify(used)}`);
});

test('จำลองเกมสุ่มจำนวนมาก ต้องจบเสมอและกระสุนไม่เพิ่ม', () => {
  for (let n = 0; n < 300; n++) {
    const count = 2 + (n % 7);
    const game = new Game('SIM');
    const players = Array.from({ length: count }, (_, i) => game.addPlayer(`s${i}`));
    game.updateSettings(players[0].id, { autoBullet: false }); // เพิ่มกระสุนรอบละนัดจะทำให้ยอดรวมเพิ่ม
    game.start(players[0].id);
    game.autoPlace();
    let total = count * game.settings.startBullets;
    let rounds = 0;
    while (game.phase !== 'over') {
      assert.ok(++rounds < 500, 'เกมไม่จบ');
      for (const p of game.players.filter((x) => x.alive && !x.submitted)) {
        if (game.phase !== 'command') break;
        const options = game.players
          .filter((v) => v.alive && v !== p)
          .flatMap((v) => Array.from({ length: 25 }, (_, cell) => ({ target: v.id, cell })).filter((s) => !v.shots[s.cell]))
          .sort(() => Math.random() - 0.5);
        game.submit(p.id, options.slice(0, Math.floor(Math.random() * (p.bullets + 1))));
      }
      reveal(game);
      const now = game.players.reduce((sum, p) => sum + p.bullets, 0);
      assert.ok(now <= total && game.players.every((p) => p.bullets >= 0));
      total = now;
    }
    assert.ok(game.winnerIds.length >= 1);
  }
});

test('ผู้ชม: เห็นข้อมูลของทุกคนเท่าที่คู่ต่อสู้เห็น ไม่มีความลับของใคร', () => {
  let compared = 0;
  for (let n = 0; n < 60; n++) {
    let seed = n + 11;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const game = new Game('SIM', { random });
    const host = game.addPlayer('H');
    for (let i = 0; i < 1 + (n % 4); i++) game.addBot(host.id, i % 2 ? 'easy' : 'hard');
    game.updateSettings(host.id, { startBullets: 10, autoBullet: true, shipEscape: true, itemShield: true, itemNuke: true, itemRadar: true });
    game.start(host.id);
    game.placeShips(host.id, FLEET);

    const check = () => {
      const watch = game.view(null);
      assert.deepEqual([watch.you, watch.myShots, watch.myScans, watch.askKick], [null, [], [], []]);
      for (const viewer of game.players) {
        const theirs = game.view(viewer.id);
        const others = (view) => view.players.filter((p) => p.id !== viewer.id);
        assert.deepEqual(others(watch), others(theirs));
        assert.deepEqual([watch.current, watch.reveal, watch.log], [theirs.current, theirs.reveal, theirs.log]);
        compared++;
      }
    };
    for (let steps = 0; game.phase !== 'over'; steps++) {
      assert.ok(steps < 3000, 'เกมไม่จบ');
      if (game.phase === 'command') {
        const bot = game.pendingBots()[0];
        if (bot) game.botAct(bot.id);
        else game.submit(host.id, []);
      } else game.step();
      check();
    }
  }
  assert.ok(compared > 1000);
});

test('ผู้ชม: ไม่ถูกถามเรื่องเตะคนหลุด แม้ไม่มีผู้เล่นออนไลน์เลย', () => {
  const { game, players } = setup(2);
  for (const p of players) {
    game.setConnected(p.id, false);
    game.markOverdue(p.id);
  }
  assert.equal(game.decider(), null);
  assert.deepEqual(game.view(null).askKick, []);
});
