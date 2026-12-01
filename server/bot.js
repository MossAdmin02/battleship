// สมองของบอท: ตัดสินใจจาก view แบบเดียวกับที่ผู้เล่นได้รับ จึงไม่เห็นเรือหรือคำสั่งของคนอื่น
const Rules = require('../public/shared');

const CELLS = Rules.SIZE * Rules.SIZE;
const SHIP_CELLS = Rules.FLEET.reduce((sum, size) => sum + size, 0);
const LEVELS = ['easy', 'hard'];
const EASY_MAX_SHOTS = 3;
const GOOD_CHANCE = 0.45; // บอทเก่งยิงทุกช่องที่โอกาสโดนถึงเกณฑ์นี้

const toMask = (ship) => Rules.cellsOf(ship).reduce((mask, cell) => mask | (1 << cell), 0);

function countBits(mask) {
  let count = 0;
  for (let bits = mask; bits; bits &= bits - 1) count++;
  return count;
}

/** ตำแหน่งวางที่เป็นไปได้ทั้งหมดของเรือแต่ละขนาด เก็บเป็น bitmask 25 บิต */
const PLACEMENTS = new Map();
for (const size of new Set(Rules.FLEET)) {
  const masks = [];
  for (let r = 0; r < Rules.SIZE; r++) {
    for (let c = 0; c < Rules.SIZE; c++) {
      for (const dir of size === 1 ? ['h'] : ['h', 'v']) {
        const ship = { size, r, c, dir };
        if (Rules.cellsOf(ship)) masks.push(toMask(ship));
      }
    }
  }
  PLACEMENTS.set(size, masks);
}

const cache = new Map();

const maskOf = (cells) => cells.reduce((mask, cell) => mask | (1 << cell), 0);

/**
 * โอกาสที่แต่ละช่องมีเรือ คิดจากการไล่ทุกรูปแบบการวางที่ตรงกับข้อมูลที่เปิดเผยแล้ว
 * board = { shots, ships, escaped } โดย ships คือเฉพาะลำที่จมแล้ว
 * ถ้า escaped: ยานใหญ่เหลือเป็นซาก 2 ช่องที่โดนแล้ว (ไม่รู้ว่าช่องไหน) และมียานเล็กเพิ่มอีกลำ
 * scans คือผลเรดาร์ของบอทเองที่สแกนกระดานนี้ ใช้ไม่ได้ถ้ากระดานนั้นสละยาน เพราะยานย้ายที่แล้ว
 */
function hitChances(board, scans = []) {
  let miss = 0;
  let hit = 0;
  for (const [cell, result] of Object.entries(board.shots)) {
    if (result === 'hit') hit |= 1 << cell;
    else miss |= 1 << cell;
  }
  let sunk = 0;
  const remaining = board.escaped ? [...Rules.FLEET.slice(1), 1] : [...Rules.FLEET];
  const wreck = board.escaped ? Rules.FLEET[0] - 1 : 0;
  for (const ship of board.ships) {
    sunk |= toMask(ship);
    remaining.splice(remaining.indexOf(ship.size), 1);
  }

  const known = board.escaped ? [] : scans;
  const must = []; // พื้นที่ที่เรดาร์บอกว่ามียานอย่างน้อยหนึ่งช่อง
  for (const scan of known) {
    if (scan.found) must.push(maskOf(scan.cells));
    else miss |= maskOf(scan.cells) & ~hit;
  }

  const key = `${miss}:${hit}:${sunk}:${wreck}:${must.join(',')}`;
  if (cache.has(key)) return cache.get(key);

  const counts = new Array(CELLS).fill(0);
  let total = 0;
  const place = (index, occupied, from) => {
    if (index === remaining.length) {
      // ช่องที่โดนแล้วแต่ไม่มีเรือ ต้องมีเท่าจำนวนช่องของซากยานพอดี (ปกติคือไม่มีเลย)
      if (countBits(hit & ~occupied) !== wreck) return;
      if (must.some((mask) => !(occupied & mask))) return;
      total++;
      for (let bits = occupied & ~sunk; bits; bits &= bits - 1) counts[31 - Math.clz32(bits & -bits)]++;
      return;
    }
    const size = remaining[index];
    const options = PLACEMENTS.get(size);
    // เรือขนาดเท่ากันสลับที่กันได้ นับครั้งเดียว
    for (let k = remaining[index - 1] === size ? from : 0; k < options.length; k++) {
      const mask = options[k];
      if (mask & (occupied | miss)) continue;
      if (!(mask & ~hit)) continue; // ถ้าโดนครบทุกช่อง ลำนั้นต้องถูกเปิดว่าจมแล้ว
      place(index + 1, occupied | mask, k + 1);
    }
  };
  place(0, sunk, 0);
  // ผลเรดาร์ขัดกับกระดาน (เจ้าของเพิ่งสละยานแบบยังเป็นความลับ) ให้คิดใหม่โดยไม่ใช้
  if (!total && known.length) return hitChances(board);

  const chances = counts.map((n) => (total ? n / total : 0));
  if (cache.size >= 500) cache.delete(cache.keys().next().value);
  cache.set(key, chances);
  return chances;
}

function shuffle(list, random) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/** สุ่มหยิบ count รายการแบบไม่ซ้ำ รายการน้ำหนักมากมีโอกาสถูกหยิบมากกว่า */
function weightedSample(list, count, weight, random) {
  const pool = list.map((item) => ({ item, w: weight(item) }));
  const picked = [];
  while (picked.length < count && pool.length) {
    let r = random() * pool.reduce((sum, p) => sum + p.w, 0);
    let i = 0;
    while (i < pool.length - 1 && (r -= pool[i].w) > 0) i++;
    picked.push(pool.splice(i, 1)[0].item);
  }
  return picked;
}

/** ช่องที่บอทจะให้ยานเล็กหนีไป หรือ null ถ้าไม่สละยาน บอทง่ายตัดสินใจครึ่งต่อครึ่ง */
function decideEscape(view, level, random = Math.random) {
  const me = view.players.find((p) => p.id === view.you);
  if (!view.settings.shipEscape || !me || !me.alive || me.submitted) return null;
  if (me.bullets < Rules.LIMITS.escapeCost || !Rules.escapableShip(me.ships, me.shots)) return null;
  if (level !== 'hard' && random() < 0.5) return null;
  const targets = Rules.escapeTargets(me.ships, me.shots);
  return targets.length ? targets[Math.floor(random() * targets.length)] : null;
}

const scansOf = (view, target) => (view.myScans || []).filter((s) => s.target === target);

const pickOne = (list, random) => list[Math.floor(random() * list.length)];

/** ช่องที่ติดกับช่องที่โดนของยานที่ยังไม่จม ตรงนั้นยิงต่อด้วยกระสุนธรรมดาคุ้มกว่า */
function nearDamage(board) {
  const sunk = new Set(board.ships.flatMap(Rules.liveCells));
  const near = new Set();
  for (const [key, result] of Object.entries(board.shots)) {
    const cell = Number(key);
    if (result !== 'hit' || sunk.has(cell)) continue;
    if (cell >= Rules.SIZE) near.add(cell - Rules.SIZE);
    if (cell < CELLS - Rules.SIZE) near.add(cell + Rules.SIZE);
    if (cell % Rules.SIZE > 0) near.add(cell - 1);
    if (cell % Rules.SIZE < Rules.SIZE - 1) near.add(cell + 1);
  }
  return near;
}

/**
 * ไอเทมที่บอทจะซื้อในรอบนี้ {type, target?, cell?} หรือ null
 * บอทง่ายซื้อสุ่มนานๆ ครั้ง บอทเก่ง: โล่ตอนใกล้แพ้, ทำลายล้างเมื่อมีช่องโอกาสดี, เรดาร์เมื่อกระสุนเหลือพอยิงต่อ
 */
function decideItem(view, level, random = Math.random) {
  const me = view.players.find((p) => p.id === view.you);
  if (!me || !me.alive || me.submitted || me.item) return null;
  const types = Object.keys(Rules.ITEMS)
    .filter((type) => view.settings[Rules.ITEMS[type].setting] && !view.myUsedUp.includes(type)
      && me.bullets >= Rules.ITEMS[type].cost);
  const enemies = view.players.filter((p) => p.id !== me.id && p.alive);
  if (!types.length || !enemies.length) return null;
  const open = (board) => Array.from({ length: CELLS }, (_, cell) => cell).filter((cell) => !board.shots[cell]);

  if (level !== 'hard') {
    if (random() >= 0.12) return null;
    const type = pickOne(types, random);
    if (type === 'shield') return { type };
    const enemy = pickOne(enemies, random);
    return { type, target: enemy.id, cell: pickOne(open(enemy), random) };
  }

  const inDanger = me.cellsLeft <= 2 || open(me).length <= 9;
  if (types.includes('shield') && inDanger && enemies.some((e) => e.bullets >= 3) && random() < 0.6) {
    return { type: 'shield' };
  }

  const boards = enemies.map((enemy) => ({ enemy, chances: hitChances(enemy, scansOf(view, enemy.id)) }));

  if (types.includes('nuke')) {
    let best = null;
    for (const { enemy, chances } of boards) {
      const near = nearDamage(enemy);
      for (const cell of open(enemy)) {
        if (near.has(cell) || chances[cell] <= (best?.chance ?? 0)) continue;
        best = { target: enemy.id, cell, chance: chances[cell] };
      }
    }
    if (best && best.chance >= 0.4 && random() < 0.7) return { type: 'nuke', target: best.target, cell: best.cell };
  }

  // เหลือกระสุนไว้ใช้ข้อมูลที่ได้ด้วย
  if (types.includes('radar') && me.bullets >= Rules.ITEMS.radar.cost + 3 && random() < 0.35) {
    let best = null;
    for (const { enemy, chances } of boards) {
      const scanned = new Set(scansOf(view, enemy.id).map((s) => s.cell));
      for (let cell = 0; cell < CELLS; cell++) {
        if (Rules.radarAnchor(cell) !== cell || scanned.has(cell)) continue;
        const area = Rules.radarCells(cell).filter((c) => !enemy.shots[c]);
        if (area.length < 3) continue;
        // ได้ข้อมูลมากที่สุดเมื่อโอกาสพบยานใกล้ครึ่งต่อครึ่ง
        const found = 1 - area.reduce((none, c) => none * (1 - chances[c]), 1);
        const score = area.length * 0.1 - Math.abs(found - 0.5) + random() * 0.05;
        if (!best || score > best.score) best = { target: enemy.id, cell, score };
      }
    }
    if (best) return { type: 'radar', target: best.target, cell: best.cell };
  }
  return null;
}

/** คืนรายการช่องที่บอทจะยิงในรอบนี้ [{target, cell}] */
function decideShots(view, level, random = Math.random) {
  const me = view.players.find((p) => p.id === view.you);
  if (!me || !me.alive || me.bullets === 0) return [];

  const enemies = view.players.filter((p) => p.id !== me.id && p.alive);
  const options = [];
  for (const enemy of enemies) {
    const chances = level === 'hard' ? hitChances(enemy, scansOf(view, enemy.id)) : null;
    const cellsLeft = SHIP_CELLS - Object.values(enemy.shots).filter((r) => r === 'hit').length;
    for (let cell = 0; cell < CELLS; cell++) {
      // ช่องที่เล็งกระสุนทำลายล้างไว้แล้ว ยิงซ้ำไม่ได้
      const nuked = me.item?.type === 'nuke' && me.item.target === enemy.id && me.item.cell === cell;
      if (!enemy.shots[cell] && !nuked) options.push({ target: enemy.id, cell, chance: chances?.[cell], cellsLeft });
    }
  }
  const pick = (list) => list.map(({ target, cell }) => ({ target, cell }));

  if (level !== 'hard') {
    const count = 1 + Math.floor(random() * Math.min(me.bullets, EASY_MAX_SHOTS));
    return pick(shuffle(options, random).slice(0, count));
  }

  const possible = options.filter((o) => o.chance > 0);

  if (enemies.length === 1) {
    // ตัวต่อตัว: บุกทุกช่องที่โอกาสดี (สุ่มน้ำหนักเล็กน้อยให้เดาทางยาก)
    const ranked = possible
      .map((o) => ({ ...o, score: o.chance * (0.75 + random() * 0.5) }))
      .sort((a, b) => b.score - a.score);
    const good = ranked.filter((o) => o.chance >= GOOD_CHANCE).length;
    return pick(ranked.slice(0, Math.min(me.bullets, Math.max(good, Math.ceil(me.bullets / 4)))));
  }

  // หลายคน: ยิงโดนคือเสียกระสุนเพื่อให้คนอื่นได้ประโยชน์ด้วย จึงยิงประหยัด และเน้นคนที่ยังแข็งแรง
  // สุ่มแบบถ่วงน้ำหนัก บอทหลายตัวจะได้ไม่แย่งยิงช่องเดียวกันจนกระสุนตกเป็นของเป้า
  const count = Math.min(me.bullets, Math.max(1, Math.floor(me.bullets / 5)));
  return pick(weightedSample(possible, count, (o) => (o.chance * o.cellsLeft) ** 2, random));
}

module.exports = { LEVELS, decideShots, decideEscape, decideItem, hitChances };
