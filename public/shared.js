// กติกาเรื่องกระดานและการวางเรือ ใช้ร่วมกันทั้งเซิร์ฟเวอร์และเบราว์เซอร์
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Rules = factory();
})(this, function () {
  const SIZE = 5;
  const FLEET = [3, 2, 1, 1];
  const ROWS = 'ABCDE';
  const LIMITS = {
    minPlayers: 2,
    maxPlayers: 8,
    minStartBullets: 1,
    maxStartBullets: 10,
    commandSeconds: [30, 60, 90, 180],
    turnOrders: ['rotate', 'fastest'],
    placingSeconds: 120,
    idleRoundsToEnd: 3, // ไม่มีใครยิงติดต่อกันกี่รอบแล้วจบเกม
    escapeCost: 4, // กระสุนที่ต้องจ่ายเพื่อสละยาน
    awayAskSeconds: 120, // หลุดนานเท่านี้ จึงถามหัวห้องว่าจะเตะออกไหม
    maxSpectators: 20, // ผู้ชมต่อห้อง
  };
  // กระสุนต่ำกว่านี้มาก เกมจะจบเพราะกระสุนหมดก่อนมีใครจมครบ (ยิงโดน 7 ครั้งจึงจมหมดหนึ่งคน)
  // autoBullet: ตั้งแต่รอบที่ 2 ทุกคนที่ยังรอดได้กระสุนเพิ่ม 1 นัดทุกรอบ
  // turnOrder: 'rotate' ผลัดกันเริ่มทีละคนทุกรอบ, 'fastest' ใครส่งคำสั่งก่อนได้ยิงก่อน
  // shipEscape: ยานใหญ่โดน 2 ช่อง จ่ายกระสุนให้ช่องที่เหลือแตกตัวหนีไปที่ใหม่ได้
  const DEFAULT_SETTINGS = {
    startBullets: 8, commandSeconds: 60, autoBullet: false, turnOrder: 'rotate', shipEscape: false,
    itemShield: false, itemNuke: false, itemRadar: false,
  };
  // ไอเทม: จ่ายกระสุนตอนวางคำสั่งแล้วใช้ในรอบนั้นเลย คนละไม่เกิน 1 ชิ้นต่อรอบ แต่ละชิ้นเปิดแยกกันในห้อง
  // once: คนละ 1 ครั้งต่อเกม ใช้แล้วหมดไป
  const ITEMS = {
    shield: { setting: 'itemShield', cost: 4, once: true }, // กันกระสุนทุกนัดที่ยิงใส่กระดานตัวเองในรอบนั้น และได้กระสุนเหล่านั้นมา
    nuke: { setting: 'itemNuke', cost: 2 }, // กระสุนทำลายล้าง โดนยานนัดเดียวจมทั้งลำ
    radar: { setting: 'itemRadar', cost: 1 }, // บอกว่าพื้นที่ 2×2 มียานไหม
  };
  const RADAR_SIZE = 2;

  /** ช่องที่เรือครอบครอง (index 0..24) หรือ null ถ้าข้อมูลผิดหรือล้นกระดาน */
  function cellsOf(ship) {
    if (!ship) return null;
    const { size, r, c, dir } = ship;
    if (![size, r, c].every(Number.isInteger)) return null;
    if (size < 1 || (dir !== 'h' && dir !== 'v')) return null;
    const cells = [];
    for (let i = 0; i < size; i++) {
      const row = dir === 'v' ? r + i : r;
      const col = dir === 'h' ? c + i : c;
      if (row < 0 || row >= SIZE || col < 0 || col >= SIZE) return null;
      cells.push(row * SIZE + col);
    }
    return cells;
  }

  /** วาง ship เพิ่มได้ไหม โดยไม่ล้นกระดานและไม่ทับเรือใน ships (เรือชิดกันได้) */
  function canPlace(ships, ship) {
    const cells = cellsOf(ship);
    if (!cells) return false;
    const used = new Set(ships.flatMap((s) => cellsOf(s) || []));
    return cells.every((cell) => !used.has(cell));
  }

  function isValidFleet(ships) {
    if (!Array.isArray(ships) || ships.length !== FLEET.length) return false;
    const placed = [];
    for (const ship of ships) {
      if (!canPlace(placed, ship)) return false;
      placed.push(ship);
    }
    const sizes = placed.map((s) => s.size).sort((a, b) => b - a);
    return sizes.every((size, i) => size === FLEET[i]);
  }

  function randomFleet(random = Math.random) {
    const ships = [];
    for (const size of FLEET) {
      const options = [];
      for (let r = 0; r < SIZE; r++) {
        for (let c = 0; c < SIZE; c++) {
          for (const dir of size === 1 ? ['h'] : ['h', 'v']) {
            const ship = { size, r, c, dir };
            if (canPlace(ships, ship)) options.push(ship);
          }
        }
      }
      ships.push(options[Math.floor(random() * options.length)]);
    }
    return ships;
  }

  /** ช่องที่ยังมีลำยานอยู่จริง (ไม่รวมช่อง gone ที่แตกตัวหนีไปแล้ว) */
  function liveCells(ship) {
    const cells = cellsOf(ship) || [];
    return ship.gone === undefined ? cells : cells.filter((cell) => cell !== ship.gone);
  }

  /** ยานใหญ่ที่สละได้ตอนนี้ คือโดนแล้ว 2 ช่องและยังเหลืออีกช่อง ไม่มีคืน null */
  function escapableShip(ships, shots) {
    return ships.find((ship) => ship.size === FLEET[0] && ship.gone === undefined
      && cellsOf(ship).filter((cell) => shots[cell] === 'hit').length === FLEET[0] - 1) || null;
  }

  /** ช่องที่หนีไปได้ คือยังไม่เคยถูกยิงและไม่มียานอยู่ */
  function escapeTargets(ships, shots) {
    const used = new Set(ships.flatMap(liveCells));
    return Array.from({ length: SIZE * SIZE }, (_, cell) => cell).filter((cell) => !shots[cell] && !used.has(cell));
  }

  /** มุมซ้ายบนของพื้นที่สแกนเมื่อกดช่อง cell (ชิดขอบจะเลื่อนเข้ามาให้อยู่ในกระดาน) */
  function radarAnchor(cell) {
    const last = SIZE - RADAR_SIZE;
    return Math.min(Math.floor(cell / SIZE), last) * SIZE + Math.min(cell % SIZE, last);
  }

  /** ช่องทั้งหมดในพื้นที่สแกนที่เริ่มจากมุม anchor */
  function radarCells(anchor) {
    return [anchor, anchor + 1, anchor + SIZE, anchor + SIZE + 1];
  }

  function cellName(cell) {
    return ROWS[Math.floor(cell / SIZE)] + ((cell % SIZE) + 1);
  }

  return {
    SIZE, FLEET, ROWS, LIMITS, DEFAULT_SETTINGS, ITEMS,
    cellsOf, liveCells, canPlace, isValidFleet, randomFleet, escapableShip, escapeTargets,
    radarAnchor, radarCells, cellName,
  };
});
