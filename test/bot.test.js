const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../server/game');
const { decideShots, hitChances } = require('../server/bot');
const Rules = require('../public/shared');

/** ตัวสุ่มที่ให้ผลเดิมทุกครั้ง */
function seeded(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** ห้องที่ทุกที่นั่งเป็นบอท (หัวห้องถูกสั่งแทนด้วย botAct) */
function botGame(levels, random) {
  const game = new Game('BOTS', { random });
  const host = game.addPlayer('host');
  Object.assign(host, { isBot: true, level: levels[0] });
  for (const level of levels.slice(1)) game.addBot(host.id, level);
  game.start(host.id);
  game.autoPlace();
  return game;
}

function playOut(game) {
  let guard = 3000;
  while (game.phase !== 'over') {
    assert.ok(guard-- > 0, 'เกมไม่จบ');
    if (game.phase === 'command') {
      const [bot] = game.pendingBots();
      game.botAct(bot.id); // submit จะ throw ถ้าบอทสั่งยิงผิดกติกา
    } else {
      game.step();
    }
  }
}

test('จัดการบอทในห้องรอ', () => {
  const game = new Game('ROOM');
  const host = game.addPlayer('A');
  const friend = game.addPlayer('B');
  assert.throws(() => game.addBot(friend.id, 'easy'), /หัวห้อง/);
  assert.throws(() => game.addBot(host.id, 'god'), /ระดับ/);
  const one = game.addBot(host.id, 'easy');
  const two = game.addBot(host.id, 'hard');
  assert.deepEqual([one.name, two.name], ['บอท 1', 'บอท 2']);
  assert.throws(() => game.removeBot(host.id, friend.id), /ไม่พบบอท/);
  assert.throws(() => game.removeBot(friend.id, one.id), /หัวห้อง/);
  game.removeBot(host.id, one.id);
  assert.equal(game.addBot(host.id, 'easy').name, 'บอท 1');
  assert.equal(game.findByToken(null), null);

  for (let i = game.players.length; i < 8; i++) game.addBot(host.id, 'easy');
  assert.throws(() => game.addBot(host.id, 'easy'), /ห้องเต็ม/);

  game.removePlayer(host.id);
  assert.equal(game.hostId, friend.id, 'บอทเป็นหัวห้องไม่ได้');
  game.removePlayer(friend.id);
  assert.equal(game.hostId, null);
  assert.equal(game.hasHumans(), false);
});

test('เล่นคนเดียวกับบอท: บอทพร้อมเอง และอยู่ต่อเมื่อเล่นอีกรอบ', () => {
  const game = new Game('SOLO');
  const host = game.addPlayer('A');
  const bot = game.addBot(host.id, 'hard');
  game.start(host.id);
  assert.ok(bot.ready && Rules.isValidFleet(bot.ships));
  assert.throws(() => game.addBot(host.id, 'easy'), /เริ่มเกมไปแล้ว/);
  assert.throws(() => game.removeBot(host.id, bot.id), /ห้องรอ/);
  assert.equal(game.view(host.id).players[1].ships.length, 0);
  game.placeShips(host.id, Rules.randomFleet());
  assert.equal(game.phase, 'command');
  assert.throws(() => game.botAct(host.id), /ไม่ใช่บอท/);
  game.botAct(bot.id);
  assert.ok(bot.submitted && bot.command.length >= 1);
  assert.deepEqual(game.pendingBots(), []);

  game.finish([host.id], 'last');
  game.rematch(host.id);
  assert.equal(game.players.length, 2);
  assert.ok(game.players[1].isBot);
});

test('คำนวณโอกาสโดน', () => {
  const empty = hitChances({ shots: {}, ships: [] });
  assert.ok(Math.abs(empty.reduce((a, b) => a + b, 0) - 7) < 1e-9, 'รวมต้องเท่าจำนวนช่องเรือ');

  const chances = hitChances({ shots: { 12: 'hit', 0: 'miss' }, ships: [] });
  assert.equal(chances[12], 1);
  assert.equal(chances[0], 0);
  assert.ok(chances[11] > chances[24] * 0.5);

  // เรือลำเล็กจมแล้ว: ไม่นับซ้ำ เหลือเรืออีก 6 ช่อง
  const sunk = hitChances({ shots: { 6: 'hit' }, ships: [{ size: 1, r: 1, c: 1, dir: 'h' }] });
  assert.equal(sunk[6], 0);
  assert.ok(Math.abs(sunk.reduce((a, b) => a + b, 0) - 6) < 1e-9);
});

test('บอทไม่แอบดูเรือ: เรือคนอื่นต่างกันแต่ข้อมูลเปิดเผยเท่ากัน ต้องตัดสินใจเหมือนกัน', () => {
  for (const level of ['easy', 'hard']) {
    const decisions = [1, 2].map((fleetSeed) => {
      const game = botGame([level, level, level], seeded(7));
      for (const p of game.players.slice(1)) p.ships = Rules.randomFleet(seeded(fleetSeed * 100 + p.id));
      return decideShots(game.view(game.players[0].id), level, seeded(99));
    });
    assert.deepEqual(decisions[0], decisions[1]);
    assert.ok(decisions[0].length >= 1);
  }
});

test('บอทล้วนเล่นจนจบได้ทุกจำนวนคนโดยไม่ผิดกติกา', () => {
  const random = seeded(1);
  for (let n = 0; n < 70; n++) {
    const levels = Array.from({ length: 2 + (n % 7) }, () => (random() < 0.5 ? 'easy' : 'hard'));
    const game = botGame(levels, random);
    playOut(game);
    assert.ok(game.winnerIds.length >= 1);
  }
});

test('ผลเรดาร์ช่วยคำนวณโอกาสโดน', () => {
  const board = { shots: {}, ships: [] };
  const area = [0, 1, 5, 6];
  const empty = hitChances(board, [{ cells: area, found: false }]);
  assert.ok(area.every((cell) => empty[cell] === 0));
  assert.ok(Math.abs(empty.reduce((a, b) => a + b, 0) - 7) < 1e-9);

  const found = hitChances(board, [{ cells: area, found: true }]);
  const sum = (chances) => area.reduce((total, cell) => total + chances[cell], 0);
  assert.ok(sum(found) >= 1 && sum(found) > sum(hitChances(board)));

  // กระดานที่สละยานแล้ว ยานย้ายที่ได้ จึงไม่ใช้ผลเก่า
  const moved = { shots: { 0: 'hit', 1: 'hit' }, ships: [], escaped: true };
  assert.deepEqual(hitChances(moved, [{ cells: [18, 19, 23, 24], found: false }]), hitChances(moved));
  // ผลที่ขัดกับกระดานจนไม่มีรูปแบบเหลือ ถูกทิ้ง
  const clash = { shots: { 0: 'miss', 1: 'miss', 5: 'miss', 6: 'miss' }, ships: [] };
  assert.deepEqual(hitChances(clash, [{ cells: area, found: true }]), hitChances(clash));
});

test('ไอเทม: บอทใช้ได้ครบทุกชนิดโดยไม่ผิดกติกา และเกมจบเสมอ', (t) => {
  const random = seeded(11);
  const used = { shield: 0, nuke: 0, radar: 0 };
  for (let n = 0; n < 160; n++) {
    const levels = Array.from({ length: 2 + (n % 5) }, () => (random() < 0.5 ? 'easy' : 'hard'));
    const game = botGame(levels, random);
    game.toLobby();
    game.updateSettings(game.hostId, {
      itemShield: true, itemNuke: true, itemRadar: true, shipEscape: n % 2 === 0, autoBullet: n % 3 === 0, startBullets: 10,
    });
    game.start(game.hostId);
    game.autoPlace();
    let guard = 6000;
    const shielded = new Set(); // บอทที่ใช้โล่ไปแล้วในเกมนี้
    while (game.phase !== 'over') {
      assert.ok(guard-- > 0, `เกม ${n} ไม่จบ`);
      if (game.phase === 'reveal') {
        game.step();
        continue;
      }
      const [bot] = game.pendingBots();
      const view = game.view(bot.id);
      // ผลเรดาร์ต้องไม่ทำให้บอทคิดว่าช่องที่มียานจริงเป็นไปไม่ได้
      for (const enemy of view.players.filter((p) => p.id !== bot.id && p.alive)) {
        if (game.player(enemy.id).escapedRound !== null) continue;
        const chances = hitChances(enemy, view.myScans.filter((s) => s.target === enemy.id));
        for (const cell of game.player(enemy.id).ships.flatMap(Rules.liveCells)) {
          if (!enemy.shots[cell]) assert.ok(chances[cell] > 0, `เกม ${n} ช่อง ${cell} โอกาสเป็นศูนย์`);
        }
      }
      game.botAct(bot.id);
      if (bot.item) used[bot.item.type]++;
      if (bot.item?.type === 'shield') {
        assert.ok(!shielded.has(bot.id), `เกม ${n} บอทใช้โล่ซ้ำ`);
        shielded.add(bot.id);
      }
    }
  }
  t.diagnostic(`โล่ ${used.shield} / ทำลายล้าง ${used.nuke} / เรดาร์ ${used.radar}`);
  assert.ok(Object.values(used).every((times) => times > 20), `บอทใช้น้อยเกินไป ${JSON.stringify(used)}`);
});

test('บอทเก่งชนะบอทง่ายบ่อยกว่าชัดเจน', (t) => {
  const random = seeded(2024);
  const games = 200;
  let hard = 0;
  let easy = 0;
  for (let n = 0; n < games; n++) {
    const levels = n % 2 ? ['hard', 'easy'] : ['easy', 'hard']; // สลับลำดับที่นั่ง
    const game = botGame(levels, random);
    playOut(game);
    if (game.winnerIds.length === 1) {
      if (game.player(game.winnerIds[0]).level === 'hard') hard++;
      else easy++;
    }
  }
  t.diagnostic(`เก่ง ${hard} / ง่าย ${easy} / เสมอ ${games - hard - easy}`);
  assert.ok(hard > games * 0.7, `บอทเก่งชนะ ${hard}/${games}`);
});
