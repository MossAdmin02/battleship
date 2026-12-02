/* global io, Rules */
(() => {
  const socket = io();
  const root = document.getElementById('app');

  let state = null; // มุมมองล่าสุดจากเซิร์ฟเวอร์
  let deadline = null; // เวลาหมดตามนาฬิกาเครื่องนี้
  let seenSeq = 0; // เหตุการณ์ล่าสุดที่เล่นแอนิเมชันไปแล้ว
  let freshEvent = null;
  let selected = []; // ช่องที่เลือกจะยิง [{target, cell}]
  let selectedRound = null;
  let targetView = null; // ผู้เล่นที่กำลังเปิดกระดานดูตอนสั่งยิง
  let escapeMode = false; // กำลังเลือกช่องให้ยานเล็กหนี
  let escapeCell = null;
  let itemMode = null; // ไอเทมที่กำลังเลือกใช้: 'shield' | 'nuke' | 'radar'
  let itemCell = null;
  const folds = { own: false, all: false, over: true, log: false }; // ส่วนที่หุบ/กางได้: กางอยู่หรือไม่
  let scrollAfterRender = null; // selector ที่ต้องเลื่อนจอไปหาหลังวาดหน้าใหม่
  let fleet = []; // เรือที่กำลังจัดวาง
  let holding = null; // index ใน Rules.FLEET ของเรือที่กำลังจะวาง
  let direction = 'h';
  let homeError = '';
  let homeTab = null; // แผงที่เปิดอยู่บนหน้าแรก: 'start' | 'mode' | 'settings'
  let returnCode = null; // ห้องเดิมที่ยังกลับเข้าได้ แต่ที่นั่งเปิดอยู่ในหน้าต่างอื่น
  let lastStateAt = 0; // ได้สถานะจากเซิร์ฟเวอร์ครั้งล่าสุดเมื่อไร

  // ---------- เก็บข้อมูลในเครื่อง ----------

  function read(storage, key) {
    try { return window[storage].getItem(key); } catch { return null; }
  }
  function write(storage, key, value) {
    try {
      if (value === null) window[storage].removeItem(key);
      else window[storage].setItem(key, value);
    } catch { /* โหมดส่วนตัวบางแบบเขียนไม่ได้ */ }
  }

  const urlCode = () => (new URLSearchParams(location.search).get('room') || '').toUpperCase();

  /** ค่าตั้งห้องที่ผู้ใช้บันทึกไว้ในเมนูตั้งค่า (เฉพาะค่าที่ยังใช้ได้) */
  function savedSettings() {
    const { minStartBullets, maxStartBullets, commandSeconds } = Rules.LIMITS;
    const out = {};
    const bullets = Number(read('localStorage', 'startBullets'));
    if (bullets >= minStartBullets && bullets <= maxStartBullets) out.startBullets = bullets;
    const seconds = Number(read('localStorage', 'commandSeconds'));
    if (commandSeconds.includes(seconds)) out.commandSeconds = seconds;
    // จำทั้งเปิดและปิด เพราะบางตัวเลือกเปิดเป็นค่าเริ่มต้น (ไม่มีค่าที่บันทึก = ใช้ค่าเริ่มต้น)
    for (const key of Object.keys(SWITCHES)) {
      const value = read('localStorage', key);
      if (value === 'on' || value === 'off') out[key] = value === 'on';
    }
    const order = read('localStorage', 'turnOrder');
    if (Rules.LIMITS.turnOrders.includes(order)) out.turnOrder = order;
    return out;
  }

  const applyEffects = () => document.body.classList.toggle('no-fx', read('localStorage', 'effects') === 'off');

  const bulletChoices = () => Array.from(
    { length: Rules.LIMITS.maxStartBullets - Rules.LIMITS.minStartBullets + 1 },
    (_, i) => Rules.LIMITS.minStartBullets + i,
  );

  function setUrlCode(code) {
    history.replaceState(null, '', code ? `?room=${code}` : location.pathname);
  }

  // ---------- สร้าง DOM (ข้อความจากผู้เล่นใส่เป็น text node เสมอ) ----------

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === false || value === null || value === undefined) continue;
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (key === 'class') el.className = value;
      else el.setAttribute(key, value === true ? '' : value);
    }
    el.append(...children.flat().filter((c) => c !== false && c !== null && c !== undefined));
    return el;
  }

  function svg(markup) {
    const holder = document.createElement('template');
    holder.innerHTML = markup; // ใช้กับรูปคงที่ในไฟล์นี้เท่านั้น
    return holder.content.firstChild;
  }

  let toastTimer = null;
  function toast(message) {
    const el = document.getElementById('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  /** ส่งคำสั่งแล้วรอคำตอบ ถ้าเงียบ (เช่น เซิร์ฟเวอร์เป็นรุ่นเก่ากว่าหน้าเว็บ) ต้องบอกผู้ใช้ */
  function emit(event, payload, done) {
    socket.timeout(5000).emit(event, payload || {}, (timedOut, res) => {
      done(timedOut ? { ok: false, timedOut: true, error: 'เซิร์ฟเวอร์ไม่ตอบ ลองปิดแล้วเปิดเซิร์ฟเวอร์ใหม่ และรีเฟรชหน้านี้' } : res);
    });
  }

  function send(event, payload, onOk) {
    if (!socket.connected) return toast('ยังเชื่อมต่อเซิร์ฟเวอร์ไม่ได้');
    emit(event, payload, (res) => {
      if (!res.ok) toast(res.error);
      else if (onOk) onOk(res);
    });
  }

  // ---------- เข้า/ออกห้อง ----------

  const request = (event, payload) => new Promise((resolve, reject) => {
    if (!socket.connected) return reject(new Error('ยังเชื่อมต่อเซิร์ฟเวอร์ไม่ได้'));
    emit(event, payload, (res) => (res.ok ? resolve(res) : reject(new Error(res.error))));
  });

  /** สร้างห้อง ถ้าระบุ bots จะเติมบอทแล้วเริ่มเกมทันที */
  async function createRoom(name, bots) {
    try {
      entered(await request('create', { name }));
      const settings = savedSettings();
      if (Object.keys(settings).length) await request('settings', settings);
      if (!bots) return;
      for (let i = 0; i < bots.count; i++) await request('addBot', { level: bots.level });
      await request('start');
    } catch (error) {
      toast(error.message);
    }
  }

  // sessionStorage จำที่นั่งของแท็บนี้ ส่วน localStorage ใช้ตอนปิดแล้วเปิดใหม่ (lastRoom = ห้องล่าสุด)
  const lastRoom = () => read('localStorage', 'lastRoom');

  function forgetRoom(code) {
    write('sessionStorage', `seat:${code}`, null);
    if (lastRoom() === code) write('localStorage', 'lastRoom', null);
  }

  // ห้องที่แท็บนี้กำลังดูอยู่ในฐานะผู้ชม จำไว้เพื่อกลับมาดูต่อเมื่อรีเฟรชหรือเน็ตหลุด
  const watchedRoom = () => read('sessionStorage', 'watching');

  function entered(res) {
    homeError = '';
    returnCode = null;
    if (res.spectator) {
      write('sessionStorage', `seat:${res.code}`, null);
      write('sessionStorage', 'watching', res.code);
    } else {
      write('sessionStorage', `seat:${res.code}`, res.token);
      write('localStorage', `seat:${res.code}`, res.token);
      write('localStorage', 'lastRoom', res.code);
      write('sessionStorage', 'watching', null);
    }
    setUrlCode(res.code);
  }

  function join(code, name, onFail, onOk) {
    const own = read('sessionStorage', `seat:${code}`);
    emit('join', { code, name, token: own || read('localStorage', `seat:${code}`), sameTab: Boolean(own) }, (res) => {
      if (res.busy) { // ที่นั่งเดิมเปิดอยู่ในหน้าต่างอื่น ให้กดปุ่มย้ายมา
        returnCode = code;
        homeError = res.error;
        return render();
      }
      if (!res.ok) return onFail(res.error, res.timedOut);
      entered(res);
      onOk?.();
    });
  }

  /** ผู้ชมกลับมาดูต่อ */
  function rewatch(code) {
    emit('watch', { code }, (res) => {
      if (res.ok) return entered(res);
      if (res.timedOut) return retryLater();
      write('sessionStorage', 'watching', null);
      setUrlCode('');
      goHome(res.error);
    });
  }

  // ---------- กลับเข้าที่นั่งเดิม ----------

  const retryLater = () => setTimeout(() => { if (socket.connected) restore(); }, 3000);

  /** พากลับเข้าห้องเดิม: หลังเน็ตหลุด รีเฟรช หรือปิดแล้วเปิดหน้าเว็บใหม่ */
  function restore() {
    const code = state?.code || urlCode() || lastRoom();
    if (!code) return;
    if (watchedRoom() === code) return rewatch(code);
    if (!state && !read('sessionStorage', `seat:${code}`)) return resume(code, false);
    join(code, read('localStorage', 'name') || '', (error, timedOut) => {
      if (timedOut) return retryLater(); // เน็ตช้า ที่นั่งยังอยู่ ลองใหม่
      forgetRoom(code);
      goHome(error);
    }, () => {
      // ช่องที่เลือกไว้ตอนหลุดยังไม่ถึงเซิร์ฟเวอร์ ส่งไปใหม่ ถ้าหมดเวลาจะได้ใช้ชุดนี้
      if (state?.phase === 'command' && selectedRound === state.round && me()?.alive && !me().submitted) {
        send('draft', { shots: selected });
      }
    });
  }

  /** กลับเข้าที่นั่งเดิมจากแท็บใหม่ takeover = ย้ายมาแม้หน้าต่างเดิมยังเปิดอยู่ */
  function resume(code, takeover) {
    const token = read('localStorage', `seat:${code}`);
    if (!token) return;
    emit('resume', { code, token, takeover }, (res) => {
      if (res.ok) return res.code && entered(res);
      if (state) return; // ระหว่างรอ ผู้ใช้เข้าห้องไปแล้ว
      if (res.timedOut) return retryLater();
      if (res.busy) {
        returnCode = code;
        return render();
      }
      write('localStorage', `seat:${code}`, null);
      forgetRoom(code);
      returnCode = null;
      if (urlCode() === code) return goHome(res.error);
      toast(res.error);
      render();
    });
  }

  let checking = false;
  let reconnectedAt = 0;
  function reconnect() {
    if (Date.now() - reconnectedAt < 8000) return; // กำลังลองอยู่ ไม่เริ่มใหม่ซ้อน
    reconnectedAt = Date.now();
    socket.disconnect().connect();
  }

  /** กลับมาที่หน้านี้ เน็ตกลับมา หรือจอค้าง: ตรวจว่ายังต่ออยู่จริง แล้วขอสถานะล่าสุด */
  function wake() {
    if (document.visibilityState === 'hidden') return;
    if (!socket.connected) return reconnect();
    if (checking) return;
    checking = true;
    socket.timeout(4000).emit('sync', {}, (timedOut, res) => {
      checking = false;
      if (timedOut) reconnect();
      else if (state && !res.inRoom) restore();
    });
  }

  document.addEventListener('visibilitychange', wake);
  window.addEventListener('pageshow', (event) => { if (event.persisted) wake(); });
  window.addEventListener('online', wake);
  // เวลาหมดแล้วหน้าจอไม่เดินต่อ หรือการเปิดคำสั่งเงียบผิดปกติ แปลว่าค้าง
  setInterval(() => {
    if (!state || !socket.connected) return;
    const overdue = deadline !== null && Date.now() > deadline + 4000;
    const stalled = state.phase === 'reveal' && Date.now() - lastStateAt > 8000;
    if (overdue || stalled) wake();
  }, 4000);

  function goHome(message = '') {
    state = null;
    homeError = message;
    homeTab = message ? 'start' : null;
    seenSeq = 0;
    render();
  }

  function leaveRoom() {
    const playing = state && ['command', 'reveal'].includes(state.phase) && me()?.alive;
    if (playing && !window.confirm('ออกตอนนี้ถือว่าตกรอบ ยืนยันออกจากห้อง?')) return;
    const { code } = state;
    const watching = spectating();
    send('leave', {}, () => {
      if (watching) write('sessionStorage', 'watching', null);
      else {
        write('localStorage', `seat:${code}`, null);
        forgetRoom(code);
      }
      setUrlCode('');
      goHome();
    });
  }

  socket.on('connect', () => {
    document.getElementById('offline').hidden = true;
    restore();
  });

  socket.on('disconnect', () => { document.getElementById('offline').hidden = false; });

  // เซิร์ฟเวอร์ถามว่าหน้านี้ยังใช้งานอยู่ไหม ก่อนจะให้หน้าต่างใหม่รับที่นั่งไป
  socket.on('alive', (reply) => reply());

  socket.on('replaced', () => {
    const code = state?.code;
    if (code) write('sessionStorage', `seat:${code}`, null); // ไม่แย่งกลับเองตอนต่อใหม่
    setUrlCode('');
    goHome('ที่นั่งนี้ถูกเปิดใช้ในหน้าต่างอื่น');
    returnCode = code || null;
    render();
  });

  socket.on('closed', () => {
    write('sessionStorage', 'watching', null);
    setUrlCode('');
    goHome('ห้องที่คุณดูอยู่ปิดแล้ว');
  });

  socket.on('state', (next) => {
    lastStateAt = Date.now();
    const first = !state || state.code !== next.code;
    const previousPhase = first ? null : state.phase;
    state = next;
    deadline = next.timeLeftMs === null ? null : Date.now() + next.timeLeftMs;

    const seq = next.lastEvent?.seq || 0;
    freshEvent = !first && seq > seenSeq ? next.lastEvent : null;
    // แจ้งเมื่อมีคนอื่นสละยานหรือใช้ไอเทม
    const news = first ? [] : next.log.filter((e) => ['escape', 'item'].includes(e.type) && e.seq > seenSeq && e.playerId !== next.you);
    if (news.length) {
      toast(news.map((e) => (e.type === 'escape'
        ? `🛸 ${e.names[e.playerId]} สละยาน!`
        : `${ITEM_INFO[e.item].icon} ${e.names[e.playerId]} ใช้${ITEM_INFO[e.item].title}`)).join(' · '));
    }
    seenSeq = seq;

    const mine = me(); // ผู้ชมไม่มีที่นั่ง
    if (!mine) { // ล้างสิ่งที่เลือกค้างจากตอนที่ยังเป็นผู้เล่น
      selected = [];
      selectedRound = null;
      targetView = null;
      escapeMode = false;
      itemMode = null;
    }
    if (next.phase === 'placing' && previousPhase !== 'placing' && mine) {
      fleet = mine.ready ? mine.ships.slice() : [];
      holding = mine.ready ? null : 0;
      direction = 'h';
    }
    if (next.phase === 'command' && mine) {
      const newRound = previousPhase !== 'command' || selectedRound !== next.round;
      if (newRound) {
        // เริ่มรอบใหม่: หุบกระดานเป้าไว้ก่อน เว้นแต่เหลือคู่ต่อสู้คนเดียว
        const enemies = next.players.filter((p) => p.id !== next.you && p.alive);
        targetView = enemies.length === 1 ? enemies[0].id : null;
        if (targetView !== null) scrollAfterRender = '.stage';
      }
      if (newRound || mine.submitted) {
        selected = next.myShots.slice();
        selectedRound = next.round;
      }
      // ตัดเป้าที่ใช้ไม่ได้แล้ว (เจ้าของกระดานออกจากห้อง หรือซ้ำกับกระสุนทำลายล้าง) และส่วนที่เกินกระสุนหลังจ่าย
      selected = selected.filter((s) => player(s.target)?.alive && !isNukeAim(s.target, s.cell)).slice(0, mine.bullets);
      if (newRound || !escapeOption()?.affordable) escapeMode = false;
      if (!escapeMode || !escapeOption().targets.includes(escapeCell)) escapeCell = null;
      if (newRound || !itemUsable(itemMode)) itemMode = null;
      if (!itemMode) itemCell = null;
      if (!player(targetView)) targetView = null;
    }
    if (next.phase === 'over' && previousPhase !== 'over') folds.over = true;
    if (previousPhase !== next.phase) window.scrollTo({ top: 0, behavior: 'smooth' });
    // เลื่อนจอตามกระดานที่เพิ่งถูกยิง
    if (['shot', 'wipe'].includes(freshEvent?.type) && next.phase === 'reveal') scrollAfterRender = '.stage';
    render();
  });

  const me = () => state.players.find((p) => p.id === state.you);
  const player = (id) => state.players.find((p) => p.id === id);
  const spectating = () => state?.you === null;
  const isHost = () => !spectating() && state.hostId === state.you;
  const displayName = (p) => (p.isBot ? `🤖 ${p.name}` : p.name);
  const BOT_LEVELS = { easy: 'ง่าย', hard: 'เก่ง' };
  const TURN_ORDERS = { rotate: 'หมุนเวียน', fastest: 'ส่งก่อนยิงก่อน' };
  const ITEM_INFO = {
    shield: { icon: '🛡️', name: 'โล่', title: 'โล่ป้องกันทั้งกระดาน', help: 'กันทุกนัดที่ยิงใส่กระดานคุณในรอบนั้น และได้กระสุนนั้นมา ใช้ได้เกมละ 1 ครั้ง' },
    nuke: { icon: '☄️', name: 'ทำลายล้าง', title: 'กระสุนทำลายล้าง', help: 'ยิงโดนยานนัดเดียว ยานลำนั้นจมทั้งลำ' },
    radar: { icon: '📡', name: 'เรดาร์', title: 'เรดาร์ 2×2', help: 'บอกแค่ว่าพื้นที่ 2×2 มียานไหม เห็นคนเดียว' },
  };
  /** ตัวเลือกเปิด/ปิดของห้อง [ชื่อ, คำอธิบาย] */
  const SWITCHES = {
    autoBullet: ['เพิ่มกระสุน 1 นัดทุกรอบ', 'ตั้งแต่รอบที่ 2 ทุกคนที่ยังรอดได้เพิ่มอัตโนมัติ'],
    shipEscape: ['ลูกเล่นสละยาน', `ยานใหญ่โดน 2 ช่อง จ่าย ${Rules.LIMITS.escapeCost} นัดให้ช่องที่เหลือหนีไปที่ใหม่`],
    ...Object.fromEntries(Object.entries(Rules.ITEMS).map(([type, { setting, cost }]) => [
      setting,
      [`${ITEM_INFO[type].icon} ${ITEM_INFO[type].title}`, `จ่าย ${cost} นัด ${ITEM_INFO[type].help}`],
    ])),
  };

  // ---------- กระดาน ----------

  const MARK = '<svg viewBox="0 0 40 40" aria-hidden="true"><path d="M20 1v38M1 20h38" class="cross"/><circle cx="20" cy="20" r="15" class="outer"/><circle cx="20" cy="20" r="8.5" class="ring"/><circle cx="20" cy="20" r="3" class="dot"/></svg>';

  // ยานมองจากด้านบน หัวชี้ไปทางขวา ยาว 100 หน่วยต่อช่อง
  const SHIP_ART = {
    1: '<path class="hull" d="M94 50L62 38L44 16H22L32 38L14 40V60L32 62L22 84H44L62 62Z"/>'
      + '<ellipse class="deck" cx="55" cy="50" rx="15" ry="8"/><path class="thrust" d="M7 44V56"/>',
    2: '<path class="hull" d="M195 50L162 34L120 30L98 12H62L72 30H28L12 38V62L28 70H72L62 88H98L120 70L162 66Z"/>'
      + '<rect class="deck" x="38" y="40" width="54" height="20" rx="5"/><path class="deck" d="M104 38H128V62H104Z"/>'
      + '<ellipse class="deck" cx="153" cy="50" rx="17" ry="8"/><path class="thrust" d="M7 41V47M7 53V59"/>',
    3: '<path class="hull" d="M296 50L268 36L224 32L208 20H164L148 7H98L110 24H46L36 31H13V69H36L46 76H110L98 93H148L164 80H208L224 68L268 64Z"/>'
      + '<rect class="deck" x="44" y="36" width="56" height="28" rx="5"/><rect class="deck" x="112" y="30" width="62" height="40" rx="6"/>'
      + '<circle class="deck" cx="143" cy="50" r="11"/><circle class="deck" cx="198" cy="50" r="9"/><circle class="deck" cx="229" cy="50" r="7"/>'
      + '<path class="deck" d="M205 50H219M235 50H250M252 44L276 50L252 56Z"/><path class="thrust" d="M7 35V41M7 47V53M7 59V65"/>',
  };

  function shipShape(ship) {
    const length = ship.size * 100;
    const vertical = ship.dir === 'v';
    const box = vertical ? `0 0 100 ${length}` : `0 0 ${length} 100`;
    const turn = vertical ? 'transform="translate(100 0) rotate(90)"' : '';
    const kind = (ship.gone !== undefined && ' wreck') || (ship.preview && ' preview') || '';
    const el = h('div', { class: `ship${kind}` }, svg(`<svg viewBox="${box}" aria-hidden="true"><g ${turn}>${SHIP_ART[ship.size]}</g></svg>`));
    if (ship.gone !== undefined) hideSegment(el, Rules.cellsOf(ship).indexOf(ship.gone), ship);
    el.style.left = `${ship.c * 20}%`;
    el.style.top = `${ship.r * 20}%`;
    el.style.width = `${(vertical ? 1 : ship.size) * 20}%`;
    el.style.height = `${(vertical ? ship.size : 1) * 20}%`;
    return el;
  }

  /** ซากยานที่สละแล้ว: เว้นช่องที่แตกตัวออกไป */
  function hideSegment(el, index, ship) {
    const from = `${(index / ship.size) * 100}%`;
    const to = `${((index + 1) / ship.size) * 100}%`;
    const mask = `linear-gradient(to ${ship.dir === 'v' ? 'bottom' : 'right'}, #000 ${from}, transparent ${from}, transparent ${to}, #000 ${to})`;
    el.style.webkitMaskImage = mask;
    el.style.maskImage = mask;
  }

  /** ตาราง 5×5 พร้อมยานและเครื่องหมาย: overlay(cell) คืน {mark, label, title} หรือ null */
  function boardGrid({ ships = [], overlay = () => null, onCell, canClick, owner, focusKey = 'place', blast = false, areas = [], shield = false, banner = null }) {
    const cells = [];
    for (let cell = 0; cell < Rules.SIZE * Rules.SIZE; cell++) {
      const info = overlay(cell);
      const clickable = Boolean(onCell) && (!canClick || canClick(cell));
      const status = info ? ` ${info.title}` : '';
      cells.push(h(clickable ? 'button' : 'div', {
        class: `cell${clickable ? ' clickable' : ''}`,
        type: clickable ? 'button' : null,
        'data-cell': cell,
        'data-focus': clickable ? `${focusKey}-${cell}` : null,
        'aria-label': clickable || info ? `${owner} ช่อง ${Rules.cellName(cell)}${status}` : null,
        onclick: clickable ? () => onCell(cell) : null,
      }, info && h('span', { class: `mark ${info.mark}` }, svg(MARK), info.label && h('b', null, info.label))));
    }
    return h('div', { class: 'frame' },
      h('div', { class: 'corner' }),
      h('div', { class: 'cols' }, [1, 2, 3, 4, 5].map((n) => h('span', null, String(n)))),
      h('div', { class: 'rows' }, [...Rules.ROWS].map((r) => h('span', null, r))),
      h('div', { class: 'sea' },
        ships.map(shipShape),
        areas.map(scanArea),
        h('div', { class: 'cells' }, cells),
        shield && h('div', { class: 'dome', 'aria-hidden': 'true' }, h('span', null, '🛡️')),
        blast && explosion(),
        banner && h('div', { class: 'banner' }, h('b', null, banner)),
      ),
    );
  }

  /** กรอบผลเรดาร์บนกระดาน: {cell: มุมซ้ายบน, kind, label} */
  function scanArea({ cell, kind, label }) {
    const el = h('div', { class: `scan ${kind}` }, h('span', null, label));
    el.style.left = `${(cell % Rules.SIZE) * 20}%`;
    el.style.top = `${Math.floor(cell / Rules.SIZE) * 20}%`;
    return el;
  }

  /** ผลเรดาร์ของฉันบนกระดานนี้ ของรอบก่อนจะจางลง */
  function scansOn(id) {
    if (state.phase === 'over') return [];
    return state.myScans.filter((s) => s.target === id).map((s) => ({
      cell: s.cell,
      kind: `${s.found ? 'found' : 'empty'}${s.round === state.round ? '' : ' old'}`,
      label: s.found ? '📡 มียาน' : '📡 ว่าง',
    }));
  }

  /** เอฟเฟกต์ระเบิดทั้งกระดาน: ลูกไฟช่องละลูก จุดไม่พร้อมกัน */
  function explosion() {
    const count = Rules.SIZE * Rules.SIZE;
    return h('div', { class: 'blast' },
      Array.from({ length: count }, (_, cell) => {
        const fire = h('i', { 'aria-hidden': 'true' });
        fire.style.animationDelay = `${((cell * 7) % count) * 40}ms`; // สลับลำดับให้ดูสุ่ม
        return fire;
      }),
      h('b', null, '💥 ระเบิด!'),
    );
  }

  /** ป้ายสถานะสั้นๆ ของผู้เล่น */
  function badgeFor(p) {
    if (state.phase === 'over') return state.winnerIds.includes(p.id) ? '🏆 ชนะ' : '💀 แพ้';
    if (p.left) return 'ออกแล้ว';
    if (!p.alive) return 'ตกรอบ';
    if (!p.connected) return 'หลุด';
    if (state.phase === 'reveal' && p.item?.type === 'shield') return '🛡️ โล่';
    if (state.phase === 'command') return p.submitted ? '✓ ส่งแล้ว' : 'กำลังเขียน…';
    return null;
  }

  function playerBoard(p) {
    const own = p.id === state.you;
    const targeting = state.phase === 'command' && !own && p.alive && me()?.alive && !me().submitted;
    const shooting = state.phase === 'reveal' && state.current?.shooterId === p.id;
    const event = ['shot', 'wipe'].includes(freshEvent?.type) && freshEvent.target === p.id ? freshEvent : null;
    const wiped = event?.type === 'wipe';

    const overlay = (cell) => {
      const pendingShot = state.current?.pending.find((s) => s.target === p.id && s.cell === cell);
      if (pendingShot) {
        return pendingShot.nuke
          ? { mark: 'pending nuke', label: '☄', title: 'กำลังจะถูกยิงด้วยกระสุนทำลายล้าง' }
          : { mark: 'pending', title: 'กำลังจะถูกยิง' };
      }
      if (event?.result === 'blocked' && event.cell === cell) return { mark: 'blocked fresh', title: 'โล่ป้องกันไว้' };
      const result = p.shots[cell];
      if (result) {
        const fresh = event && (event.cells ? event.cells.includes(cell) : event.cell === cell) ? ' fresh' : '';
        return { mark: `${result}${fresh}`, title: result === 'hit' ? 'โดนเรือ' : 'ยิงพลาด' };
      }
      if (state.phase === 'command') {
        if (isNukeAim(p.id, cell)) return { mark: 'aim nuke', label: '☄', title: 'เล็งกระสุนทำลายล้าง' };
        const index = selected.findIndex((s) => s.target === p.id && s.cell === cell);
        if (index >= 0) return { mark: 'aim', label: String(index + 1), title: 'เลือกไว้' };
      }
      return null;
    };

    const badge = badgeFor(p);
    let outcome = '';
    if (state.phase === 'over') outcome = state.winnerIds.includes(p.id) ? ' win' : ' lose';
    const nuked = Boolean(event?.nuke) && event.result === 'hit';
    let struck = null;
    if (event) struck = wiped ? 'wiped' : `struck-${nuked ? 'nuke' : event.result}`;
    const shielded = p.item?.type === 'shield' && state.phase !== 'over';
    // กระดานที่กำลังระเบิดยังไม่หรี่ จะได้เห็นเอฟเฟกต์ชัด
    const classes = ['board', own && 'own', !p.alive && !wiped && !nuked && 'dead', targeting && 'targetable', shooting && 'shooting', shielded && 'shielded', struck];
    return h('section', { class: classes.filter(Boolean).join(' '), 'data-player': p.id },
      boardGrid({
        owner: p.name,
        focusKey: `cell-${p.id}`,
        ships: p.ships,
        overlay,
        blast: wiped,
        areas: scansOn(p.id),
        shield: shielded,
        banner: nuked ? '☄️ ทำลายล้าง!' : null,
        onCell: targeting ? (cell) => toggleShot(p.id, cell) : null,
        canClick: (cell) => !p.shots[cell],
      }),
      h('div', { class: 'info' },
        h('span', { class: 'bullets', title: 'กระสุน และคะแนน' }, `● ${p.bullets}`, h('b', { class: 'score' }, ` ★ ${p.score}`)),
        badge && h('span', { class: `badge${outcome}` }, badge),
        h('span', { class: 'nametag' }, own ? `${p.name} (คุณ)` : displayName(p)),
      ),
    );
  }

  function toggleShot(target, cell) {
    if (isNukeAim(target, cell)) return toast('ช่องนี้เล็งกระสุนทำลายล้างไว้แล้ว');
    const index = selected.findIndex((s) => s.target === target && s.cell === cell);
    if (index >= 0) selected.splice(index, 1);
    else if (selected.length >= me().bullets) return toast(`คุณมีกระสุน ${me().bullets} นัด (กดช่องเดิมเพื่อยกเลิก)`);
    else selected.push({ target, cell });
    send('draft', { shots: selected });
    render();
  }

  // ---------- เลือกเป้า และดูการเปิดคำสั่ง ----------

  const nameOf = (id) => {
    if (id === state.you) return 'คุณ';
    const p = player(id);
    return p ? displayName(p) : '?';
  };

  /** ส่วนที่กดหัวเพื่อหุบ/กางได้ */
  function fold(key, title, content, info) {
    const open = folds[key];
    return h('section', { class: `fold${open ? ' open' : ''}`, 'data-fold': key },
      h('button', {
        type: 'button',
        class: 'fold-head',
        'aria-expanded': String(open),
        'data-focus': `fold-${key}`,
        onclick: () => {
          folds[key] = !folds[key];
          if (folds[key]) scrollAfterRender = `[data-fold="${key}"]`;
          render();
        },
      }, h('span', null, `${open ? '▾' : '▸'} ${title}`), info && h('small', null, info)),
      open && h('div', { class: 'fold-body' }, content()),
    );
  }

  /** ภาพย่อของกระดาน ช่วยตัดสินใจก่อนเปิดดูกระดานจริง */
  function miniBoard(p) {
    return h('span', { class: 'mini', 'aria-hidden': 'true' }, Array.from({ length: Rules.SIZE * Rules.SIZE }, (_, cell) => {
      const aimed = selected.some((s) => s.target === p.id && s.cell === cell);
      return h('i', { class: p.shots[cell] || (isNukeAim(p.id, cell) ? 'nuke' : (aimed && 'aim') || '') });
    }));
  }

  function pickTarget(id) {
    if (itemMode && itemMode !== 'shield') { // กำลังเลือกที่ใช้ไอเทม กดคนเดิมซ้ำไม่หุบ
      if (!player(id).alive) return toast('คนนี้ตกรอบแล้ว');
      targetView = id;
      itemCell = null;
      scrollAfterRender = '.stage';
      return render();
    }
    targetView = targetView === id && !escapeMode ? null : id; // กดคนเดิมซ้ำ = หุบ
    escapeMode = false;
    if (targetView !== null) scrollAfterRender = '.stage';
    render();
  }

  function targetPicker(players) {
    return h('div', { class: 'picker', role: 'group', 'aria-label': 'เลือกผู้เล่นเพื่อเปิดกระดาน' },
      players.filter((p) => p.id !== state.you).map((p) => {
        const aimed = selected.filter((s) => s.target === p.id).length + (nukeAim()?.target === p.id ? 1 : 0);
        const active = targetView === p.id;
        return h('button', {
          type: 'button',
          class: `pick${active ? ' active' : ''}${p.alive ? '' : ' dead'}`,
          'aria-pressed': String(active),
          'data-pick': p.id,
          'data-focus': `pick-${p.id}`,
          onclick: () => pickTarget(p.id),
        },
        miniBoard(p),
        h('span', { class: 'pick-text' },
          h('b', null, displayName(p)),
          h('small', null, `● ${p.bullets} · ยาน ${p.cellsLeft} ช่อง${p.escaped ? ' 🛸' : ''}`),
          h('small', { class: 'pick-state' }, h('b', { class: 'score' }, `★ ${p.score}`), ` ${badgeFor(p) || ''}`),
        ),
        aimed > 0 && h('em', { class: 'count' }, `เล็ง ${aimed}`));
      }),
    );
  }

  function targetStage() {
    const p = player(targetView);
    if (!p) {
      const canShoot = me().alive && !me().submitted;
      // ยังไม่มีกระดานเปิดอยู่ เวลานับถอยหลังจึงมาอยู่ในกรอบนี้
      return h('div', { class: 'prompt' },
        h('p', null, canShoot ? '👆 เลือกคนที่จะโจมตี แล้วกระดานจะเปิดขึ้น' : '👆 เลือกผู้เล่นเพื่อดูกระดาน'),
        h('p', null, `รอบที่ ${state.round} · `, timer()),
      );
    }
    return h('section', { class: 'panel stage' },
      h('div', { class: 'stage-head' },
        h('h2', null, `🎯 ${displayName(p)}`),
        timer(),
        h('button', { type: 'button', class: 'close', 'data-focus': 'close', onclick: closeTarget }, 'หุบกระดาน ✕'),
      ),
      playerBoard(p),
    );
  }

  /** หุบแล้วพากลับไปที่รายชื่อ จะได้เลือกคนใหม่ได้ทันที */
  function closeTarget() {
    targetView = null;
    scrollAfterRender = '.picker';
    render();
  }

  // ---------- สละยาน ----------

  /** ตอนนี้สละยานได้ไหม คืน { targets, affordable } หรือ null ถ้ายังไม่เข้าเงื่อนไข */
  function escapeOption() {
    const mine = me();
    if (state.phase !== 'command' || !state.settings.shipEscape || !mine.alive || mine.submitted) return null;
    if (!Rules.escapableShip(mine.ships, mine.shots)) return null;
    const targets = Rules.escapeTargets(mine.ships, mine.shots);
    return targets.length ? { targets, affordable: mine.bullets >= state.limits.escapeCost } : null;
  }

  function setEscapeMode(on) {
    escapeMode = on;
    escapeCell = null;
    itemMode = null;
    itemCell = null;
    scrollAfterRender = on || targetView !== null ? '.stage' : '.picker';
    render();
  }

  function escapeStage() {
    const mine = me();
    const { targets } = escapeOption();
    const preview = escapeCell !== null
      && { size: 1, r: Math.floor(escapeCell / Rules.SIZE), c: escapeCell % Rules.SIZE, dir: 'h', preview: true };
    return h('section', { class: 'panel stage escaping' },
      h('div', { class: 'stage-head' },
        h('h2', null, '🛸 เลือกช่องหนี'),
        timer(),
        h('button', { type: 'button', class: 'close', 'data-focus': 'escape-cancel', onclick: () => setEscapeMode(false) }, 'ยกเลิก ✕'),
      ),
      h('section', { class: 'board own' }, boardGrid({
        owner: mine.name,
        focusKey: 'escape',
        ships: preview ? [...mine.ships, preview] : mine.ships,
        overlay: (cell) => (mine.shots[cell] ? { mark: mine.shots[cell], title: mine.shots[cell] === 'hit' ? 'โดนเรือ' : 'ยิงพลาด' } : null),
        onCell: (cell) => { escapeCell = cell; render(); },
        canClick: (cell) => targets.includes(cell),
      })),
    );
  }

  function escapeBar() {
    const cost = state.limits.escapeCost;
    return h('div', { class: 'actions' },
      h('span', null, escapeCell === null ? 'กดช่องสีเขียวที่จะให้ยานเล็กหนีไป' : `หนีไปช่อง ${Rules.cellName(escapeCell)}`),
      h('button', {
        type: 'button',
        class: 'primary',
        disabled: escapeCell === null,
        onclick: () => send('escape', { cell: escapeCell }, () => toast('🛸 ยานเล็กหนีไปแล้ว')),
      }, `ยืนยันสละยาน (−${cost} นัด)`),
    );
  }

  /** ปุ่มเริ่มสละยานในแถบคำสั่ง */
  function escapeButton() {
    const option = escapeOption();
    if (!option) return null;
    const cost = state.limits.escapeCost;
    return h('button', {
      type: 'button',
      class: 'escape',
      'data-focus': 'escape',
      disabled: !option.affordable,
      onclick: () => setEscapeMode(true),
    }, option.affordable ? `🛸 สละยานหนี (−${cost} นัด)` : `🛸 สละยานได้เมื่อมี ${cost} นัด`);
  }

  // ---------- ไอเทม ----------

  /** กระสุนทำลายล้างที่ฉันซื้อและเล็งไว้ในรอบนี้ */
  function nukeAim() {
    const item = state.phase === 'command' ? me()?.item : null;
    return item?.type === 'nuke' ? item : null;
  }

  const isNukeAim = (target, cell) => nukeAim()?.target === target && nukeAim().cell === cell;

  const roomItems = () => Object.keys(Rules.ITEMS).filter((type) => state.settings[Rules.ITEMS[type].setting]);

  /** ไอเทมของห้องที่ฉันยังมีให้ซื้อ (แบบเกมละครั้งที่ใช้ไปแล้วไม่แสดงอีก) */
  const shopItems = () => roomItems().filter((type) => !state.myUsedUp.includes(type));

  /** ตอนนี้ซื้อไอเทมชนิดนี้ได้ไหม */
  function itemUsable(type) {
    if (state.phase !== 'command' || !shopItems().includes(type)) return false;
    const mine = me();
    return mine.alive && !mine.submitted && !mine.item && mine.bullets >= Rules.ITEMS[type].cost;
  }

  function startItem(type) {
    itemMode = type;
    itemCell = null;
    escapeMode = false;
    if (targetView !== null && !player(targetView).alive) targetView = null;
    scrollAfterRender = targetView !== null ? '.stage' : '.picker';
    render();
  }

  function cancelItem() {
    itemMode = null;
    itemCell = null;
    scrollAfterRender = targetView !== null ? '.stage' : '.picker';
    render();
  }

  function buyItem() {
    const type = itemMode;
    const payload = type === 'shield' ? { type } : { type, target: targetView, cell: itemCell };
    send('item', payload, () => {
      itemMode = null;
      itemCell = null;
      if (targetView !== null) scrollAfterRender = '.stage';
      if (type === 'radar') {
        // เซิร์ฟเวอร์ส่งสถานะใหม่มาก่อนคำตอบเสมอ ผลสแกนล่าสุดจึงอยู่ในนั้นแล้ว
        toast(state.myScans[state.myScans.length - 1]?.found ? '📡 พบยานในพื้นที่นี้!' : '📡 ไม่พบยานในพื้นที่นี้');
      } else toast(type === 'shield' ? '🛡️ เปิดโล่แล้ว รอบนี้กระดานคุณปลอดภัย' : '☄️ เล็งกระสุนทำลายล้างแล้ว');
      render();
    });
  }

  /** กระดานเป้าตอนเลือกที่ใช้เรดาร์หรือกระสุนทำลายล้าง */
  function itemStage() {
    const info = ITEM_INFO[itemMode];
    const cancel = h('button', { type: 'button', class: 'close', 'data-focus': 'item-cancel', onclick: cancelItem }, 'ยกเลิก ✕');
    const p = player(targetView);
    if (!p) {
      return h('div', { class: 'prompt' },
        h('p', null, `${info.icon} เลือกคนที่จะใช้${info.title}`),
        h('p', null, timer()),
        cancel,
      );
    }
    const radar = itemMode === 'radar';
    const open = (cell) => !p.shots[cell];
    const areas = scansOn(p.id);
    if (radar && itemCell !== null) areas.push({ cell: itemCell, kind: 'preview', label: '📡' });
    return h('section', { class: `panel stage using ${itemMode}` },
      h('div', { class: 'stage-head' },
        h('h2', null, `${info.icon} ${displayName(p)}`),
        timer(),
        cancel,
      ),
      h('section', { class: 'board targetable' }, boardGrid({
        owner: p.name,
        focusKey: 'item-cell',
        ships: p.ships,
        areas,
        overlay: (cell) => {
          if (p.shots[cell]) return { mark: p.shots[cell], title: p.shots[cell] === 'hit' ? 'โดนเรือ' : 'ยิงพลาด' };
          if (!radar && itemCell === cell) return { mark: 'aim nuke', label: '☄', title: 'เลือกไว้' };
          return null;
        },
        onCell: (cell) => { itemCell = radar ? Rules.radarAnchor(cell) : cell; render(); },
        canClick: radar ? (cell) => Rules.radarCells(Rules.radarAnchor(cell)).some(open) : open,
      })),
    );
  }

  function itemBar() {
    const info = ITEM_INFO[itemMode];
    const { cost } = Rules.ITEMS[itemMode];
    const shield = itemMode === 'shield';
    const radar = itemMode === 'radar';
    let hint = `${info.icon} ${info.help}`;
    if (!shield && itemCell === null) hint = radar ? 'กดบนกระดานเพื่อเลือกพื้นที่ 2×2' : 'กดช่องที่จะยิง ยานตรงนั้นจะจมทั้งลำ';
    else if (radar) hint = `สแกนพื้นที่ ${Rules.cellName(itemCell)}–${Rules.cellName(Rules.radarCells(itemCell)[3])}`;
    else if (!shield) hint = `ยิงช่อง ${Rules.cellName(itemCell)}`;
    return h('div', { class: 'actions item-bar' },
      h('span', null, hint),
      h('div', { class: 'actions-row' },
        shield && h('button', { type: 'button', 'data-focus': 'item-cancel', onclick: cancelItem }, 'ยกเลิก'),
        h('button', {
          type: 'button',
          class: 'primary',
          'data-focus': 'item-confirm',
          disabled: !shield && itemCell === null,
          onclick: buyItem,
        }, `ยืนยันใช้ (−${cost} นัด)`),
      ),
    );
  }

  /** แถวปุ่มซื้อไอเทมใต้กระดาน */
  function shopRow() {
    const mine = me();
    if (mine.item) {
      const info = ITEM_INFO[mine.item.type];
      return h('p', { class: 'used' }, `รอบนี้ใช้ ${info.icon} ${info.title} แล้ว`);
    }
    const items = shopItems();
    if (!items.length) return null;
    return h('div', { class: 'shop', role: 'group', 'aria-label': 'ซื้อไอเทมด้วยกระสุน' }, items.map((type) => {
      const info = ITEM_INFO[type];
      const { cost } = Rules.ITEMS[type];
      return h('button', {
        type: 'button',
        class: 'item',
        'data-item': type,
        'data-focus': `item-${type}`,
        title: info.help,
        'aria-label': `${info.title} จ่าย ${cost} นัด`,
        disabled: mine.bullets < cost,
        onclick: () => startItem(type),
      }, h('b', null, `${info.icon} ${info.name}`), h('small', null, `−${cost} นัด`));
    }));
  }

  /** รายการช่องที่เลือกไว้ทุกกระดาน (เพราะเปิดดูได้ทีละคน) กดเพื่อยกเลิกได้ก่อนส่ง */
  function aimList() {
    const nuke = nukeAim();
    if (!selected.length && !nuke) return null;
    const locked = me().submitted;
    // กระสุนทำลายล้างซื้อแล้วยกเลิกไม่ได้
    const special = nuke && h('span', { class: 'chip aim nuke' }, `☄️ ${nameOf(nuke.target)} ${Rules.cellName(nuke.cell)}`);
    return h('div', { class: 'chips aims', role: 'group', 'aria-label': 'คำสั่งยิงของคุณ' }, special, selected.map((s, i) => {
      const text = `${i + 1}. ${nameOf(s.target)} ${Rules.cellName(s.cell)}`;
      if (locked) return h('span', { class: 'chip aim' }, text);
      return h('button', {
        type: 'button',
        class: 'chip aim',
        'aria-label': `ยกเลิก ${text}`,
        'data-focus': `aim-${s.target}-${s.cell}`,
        onclick: () => toggleShot(s.target, s.cell),
      }, `${text} ✕`);
    }));
  }

  /** ลำดับผู้ยิงของรอบนี้ ใครยิงแล้ว กำลังยิง หรือรออยู่ */
  function turnStrip() {
    const { order = [], waiting = [] } = state.reveal || {};
    if (!order.length) return null;
    return h('ol', { class: 'turns', 'aria-label': 'ลำดับการเปิดคำสั่ง' }, order.map((id) => {
      let status = 'done';
      if (state.current?.shooterId === id) status = 'now';
      else if (waiting.includes(id)) status = 'wait';
      const icon = { done: '✓ ', now: '▶ ', wait: '' }[status];
      return h('li', { class: status, 'aria-current': status === 'now' ? 'step' : null }, `${icon}${nameOf(id)}`);
    }));
  }

  /** แสดงทีละคน: ใครกำลังยิง ยิงใส่ใคร และกระดานที่กำลังถูกยิง */
  function revealStage() {
    const shooterId = state.current?.shooterId;
    const last = state.lastEvent;
    if (shooterId === undefined) {
      return h('p', { class: 'prompt' }, last.type === 'idle' ? 'รอบนี้ไม่มีใครยิง' : 'กำลังเปิดคำสั่ง…');
    }
    const opened = state.log.filter((e) => e.type === 'open' && e.shooterId === shooterId).pop()?.seq ?? Infinity;
    const fired = state.log.filter((e) => e.type === 'shot' && e.shooterId === shooterId && e.seq > opened);
    const { pending } = state.current;
    const targetId = ['shot', 'wipe'].includes(last.type) ? last.target : pending[0]?.target ?? fired[fired.length - 1]?.target;
    const target = player(targetId);

    const side = (label, id, kind) => h('span', { class: `who ${kind}` },
      h('small', null, `${label} · ★ ${player(id)?.score ?? 0}`), h('b', null, nameOf(id)));

    return h('section', { class: 'panel stage' },
      h('div', { class: 'versus' },
        side('ผู้ยิง', shooterId, 'shooter'),
        h('span', { class: 'arrow', 'aria-hidden': 'true' }, '➜'),
        target && side('เป้าหมาย', targetId, 'victim'),
      ),
      target && playerBoard(target),
    );
  }

  // ---------- หน้าแรก ----------

  /** ช่องใส่ชื่อ พร้อมตัวช่วยตรวจว่าใส่แล้วก่อนทำคำสั่งต่อ */
  function nameField(error) {
    const input = h('input', { id: 'name', maxlength: 16, placeholder: 'ชื่อของคุณ', autocomplete: 'nickname', value: read('localStorage', 'name') || '' });
    input.addEventListener('input', () => write('localStorage', 'name', input.value.trim() || null));
    return {
      element: h('label', { class: 'field' }, 'ชื่อผู้เล่น', input),
      withName(action) {
        const name = input.value.trim();
        if (!name) {
          error.textContent = 'กรุณาใส่ชื่อก่อน';
          return input.focus();
        }
        write('localStorage', 'name', name);
        action(name);
      },
    };
  }

  function startPanel() {
    const error = h('p', { class: 'error', role: 'alert' }, homeError);
    const name = nameField(error);
    const codeInput = h('input', { id: 'code', maxlength: 4, placeholder: 'รหัสห้อง', 'aria-label': 'รหัสห้อง', autocapitalize: 'characters', autocomplete: 'off', value: urlCode() });

    const create = () => name.withName((value) => createRoom(value));
    const enter = (event) => {
      event.preventDefault();
      const code = codeInput.value.trim().toUpperCase();
      if (!code) return create();
      name.withName((value) => join(code, value, (message) => { error.textContent = message; }));
    };

    const invited = Boolean(urlCode());
    const joinRow = h('div', { class: 'row' }, codeInput, h('button', { type: 'submit', class: invited ? 'primary' : '' }, 'เข้าห้อง'));
    const createButton = h('button', { type: 'button', class: invited ? '' : 'primary', onclick: create }, 'สร้างห้องใหม่');

    return h('div', { class: 'panel' },
      h('button', { type: 'button', class: 'ghost back', onclick: () => openTab(null) }, '← กลับหน้าหลัก'),
      h('form', { onsubmit: enter },
        name.element,
        invited ? [joinRow, h('div', { class: 'or' }, 'หรือ'), createButton]
          : [createButton, h('div', { class: 'or' }, 'หรือเข้าห้องของเพื่อน'), joinRow],
        h('p', { class: 'muted hint' }, '👁 ห้องที่เริ่มเกมแล้ว จะเข้าไปเป็นผู้ชม'),
        error,
      ),
    );
  }

  function modePanel() {
    const error = h('p', { class: 'error', role: 'alert' });
    const name = nameField(error);
    const count = h('select', { id: 'bot-count' }, Array.from(
      { length: Rules.LIMITS.maxPlayers - 1 },
      (_, i) => h('option', { value: i + 1, selected: i + 1 === 3 }, `${i + 1} ตัว`),
    ));
    const level = h('select', { id: 'bot-level' }, Object.entries(BOT_LEVELS).map(
      ([value, label]) => h('option', { value, selected: value === 'hard' }, label),
    ));

    return h('div', { class: 'panel' },
      h('h2', null, 'โหมดการเล่น'),
      name.element,
      h('section', { class: 'mode' },
        h('h3', null, '👥 เล่นกับเพื่อน'),
        h('p', null, 'สร้างห้องหรือเข้าห้องด้วยรหัส เล่นได้ 2–8 คน เติมบอทในห้องได้'),
        h('button', { type: 'button', onclick: () => openTab('start') }, 'สร้าง / เข้าห้อง'),
      ),
      h('section', { class: 'mode' },
        h('h3', null, '🤖 เล่นกับบอท'),
        h('label', { class: 'setting' }, 'จำนวนบอท', count),
        h('label', { class: 'setting' }, 'ความเก่ง', level),
        h('button', {
          type: 'button',
          class: 'primary',
          onclick: () => name.withName((value) => createRoom(value, { count: Number(count.value), level: level.value })),
        }, 'เริ่มเล่นกับบอท'),
      ),
      error,
    );
  }

  /** สวิตช์ตัวเลือกของห้อง ใช้ทั้งหน้าตั้งค่าและห้องรอ */
  function settingSwitches(current, attrs) {
    return Object.entries(SWITCHES).flatMap(([key, [label, help]]) => [
      key === Rules.ITEMS.shield.setting
        && h('h3', { class: 'items-head' }, '🎒 ไอเทม', h('small', null, 'ซื้อด้วยกระสุนตอนวางคำสั่ง รอบละ 1 ชิ้น')),
      h('label', { class: 'setting switch' },
        h('span', null, label, h('small', null, help)),
        h('input', { type: 'checkbox', 'data-setting': key, checked: current[key], ...attrs(key) }),
      ),
    ]);
  }

  function settingsPanel() {
    const current = { ...Rules.DEFAULT_SETTINGS, ...savedSettings() };
    const name = nameField(h('p'));
    const select = (key, label, values, format) => h('label', { class: 'setting' }, label,
      h('select', { onchange: (e) => write('localStorage', key, e.target.value) },
        values.map((v) => h('option', { value: v, selected: v === current[key] }, format(v)))),
    );
    return h('div', { class: 'panel' },
      h('h2', null, 'ตั้งค่า'),
      name.element,
      select('startBullets', 'กระสุนเริ่มต้นของห้องที่ฉันสร้าง', bulletChoices(), (v) => `${v} นัด`),
      select('commandSeconds', 'เวลาเขียนคำสั่งยิง', Rules.LIMITS.commandSeconds, (v) => `${v} วินาที`),
      select('turnOrder', 'ลำดับการยิง', Rules.LIMITS.turnOrders, (v) => TURN_ORDERS[v]),
      settingSwitches(current, (key) => ({
        onchange: (e) => write('localStorage', key, e.target.checked ? 'on' : 'off'),
      })),
      h('label', { class: 'setting switch' }, 'เอฟเฟกต์เคลื่อนไหว', h('input', {
        type: 'checkbox',
        checked: read('localStorage', 'effects') !== 'off',
        onchange: (e) => {
          write('localStorage', 'effects', e.target.checked ? null : 'off');
          applyEffects();
        },
      })),
      h('p', { class: 'muted' }, 'บันทึกในเครื่องนี้โดยอัตโนมัติ'),
    );
  }

  function openTab(id) {
    homeTab = homeTab === id ? null : id;
    homeError = '';
    if (homeTab) scrollAfterRender = '.home .panel';
    render();
  }

  /** ปุ่มย้ายที่นั่งเดิมมาหน้านี้ แสดงเมื่อที่นั่งยังเปิดอยู่ที่อื่น */
  function resumeCard() {
    if (!returnCode) return null;
    return h('div', { class: 'panel resume' },
      h('p', { class: 'muted' }, 'ที่นั่งของคุณเปิดอยู่ในหน้าต่างอื่น'),
      h('button', { type: 'button', class: 'primary', 'data-focus': 'resume', onclick: () => resume(returnCode, true) },
        `↩ กลับเข้าห้อง ${returnCode} ที่หน้านี้`),
    );
  }

  function homeView() {
    const menu = (id, title, subtitle, extra = '') => h('button', {
      type: 'button',
      class: `menu ${extra}${homeTab === id ? ' active' : ''}`,
      'data-tab': id,
      'aria-expanded': String(homeTab === id),
      onclick: () => openTab(id),
    }, h('b', null, title), h('small', null, subtitle));
    const panels = { start: startPanel, mode: modePanel, settings: settingsPanel };

    // กดเข้าเล่นแล้ว เหลือเฉพาะแผงเข้าห้อง ไม่มีภาพยาน เมนู และกติกา
    if (homeTab === 'start') return h('div', { class: 'home' }, resumeCard(), startPanel());

    return h('div', { class: 'home' },
      resumeCard(),
      h('div', { class: 'hero' }, h('img', { src: 'img/hero', width: 700, height: 360, alt: 'ยานรบกลางอวกาศ' })),
      h('nav', { class: 'mainmenu', 'aria-label': 'เมนูหลัก' },
        menu('mode', 'โหมดการเล่น', 'GAME MODE'),
        menu('start', 'START GAME', 'เข้าเล่น', 'start'),
        menu('settings', 'ตั้งค่า', 'SETTINGS'),
      ),
      homeTab && panels[homeTab](),
      h('div', { class: 'panel' }, rulesBox(false)),
    );
  }

  function rulesBox(open) {
    return h('details', { class: 'rules', open },
      h('summary', null, 'กติกา'),
      h('ol', null,
        h('li', null, 'เล่น 2–8 คน คนละ 1 กระดาน 5×5 วางเรือ 4 ลำ (ขนาด 3, 2, 1, 1 ช่อง) ตรงไหนก็ได้'),
        h('li', null, 'ช่วงสั่งยิง: ทุกคนเลือกช่องบนกระดานคนอื่นแบบลับๆ จะยิงกี่นัดก็ได้ตามกระสุนที่มี หรือเก็บไว้ก็ได้'),
        h('li', null, 'ช่วงเปิดคำสั่ง: เปิดทีละคน ปกติผลัดกันเริ่มทีละคนทุกรอบ หัวห้องเลือกแบบ "ส่งก่อนยิงก่อน" ได้'),
        h('li', null, 'ถ้าคำสั่งที่เปิดอยู่เล็งครบทุกช่องที่เหลือของกระดานใด กระดานนั้นระเบิดและตกรอบ ไม่ต้องยิงทีละนัด'),
        h('li', null, h('b', null, 'ยิงพลาด'), ' กระสุนนัดนั้นเป็นของเจ้าของกระดานทันที'),
        h('li', null, h('b', null, 'ยิงโดน'), ' กระสุนนัดนั้นหายไปจากเกม และคนยิงได้ 1 คะแนน (กระสุนทำลายล้างได้ช่องละ 1 คะแนนตามที่ทำลาย) คะแนนไม่ใช้ตัดสินแพ้ชนะ'),
        h('li', null, `ใครหลุดเกิน ${Rules.LIMITS.awayAskSeconds / 60} นาที หัวห้อง (หรือคนถัดไปถ้าหัวห้องหลุด) จะถูกถามว่าจะเตะออกไหม ถ้ารอต่อจะถามอีกครั้งเมื่อครบเวลา`),
        h('li', null, 'ยิงช่องที่เพิ่งถูกคนอื่นยิงไปก่อนในรอบเดียวกัน นับว่าพลาด'),
        h('li', null, 'เรือจมครบทุกลำ = ตกรอบ นัดที่ยังรอยิงกระดานนั้นจะถูกข้าม คนสุดท้ายที่รอดเป็นผู้ชนะ'),
        h('li', null, 'ถ้ากระสุนหมดทุกคน หรือไม่มีใครยิง 3 รอบติด คนที่เหลือช่องเรือมากที่สุดชนะ'),
        h('li', null, 'ถ้าห้องเปิด "เพิ่มกระสุน 1 นัดทุกรอบ" ตั้งแต่รอบที่ 2 ทุกคนที่ยังรอดได้กระสุนเพิ่มคนละ 1 นัด'),
        h('li', null, `ถ้าห้องเปิด "สละยาน": ยานใหญ่โดน 2 ช่อง จ่าย ${Rules.LIMITS.escapeCost} นัดตอนวางคำสั่ง ให้ช่องที่เหลือหนีไปช่องว่างที่ยังไม่ถูกยิง`),
        h('li', null, 'ไอเทม (ห้องต้องเปิดก่อน): จ่ายกระสุนตอนวางคำสั่ง ใช้ได้รอบละ 1 ชิ้น ซื้อแล้วคืนไม่ได้ คนอื่นรู้ชนิดตอนเปิดคำสั่ง',
          h('ul', null, Object.entries(Rules.ITEMS).map(([type, { cost }]) => h('li', null,
            h('b', null, `${ITEM_INFO[type].icon} ${ITEM_INFO[type].title}`), ` (${cost} นัด) ${ITEM_INFO[type].help}`))),
        ),
        h('li', null, 'หัวห้องเพิ่มบอทได้ บอทเห็นข้อมูลเท่าผู้เล่นคนหนึ่ง ไม่รู้ตำแหน่งเรือที่ซ่อนอยู่'),
        h('li', null, 'ห้องที่เริ่มเกมแล้ว คนใหม่เข้าไปเป็นผู้ชมได้ ดูได้อย่างเดียว ไม่เห็นตำแหน่งยานหรือคำสั่งที่ยังเป็นความลับ'),
      ),
    );
  }

  // ---------- ผู้ชม ----------

  /** ป้ายบอกว่ากำลังดูอยู่ ไม่ได้เล่น */
  const watchNote = () => spectating() && h('p', { class: 'watching' }, '👁 คุณกำลังรับชม ดูได้อย่างเดียว');

  const audience = () => (state.spectators ? `👁 ผู้ชม ${state.spectators} คน` : '');

  const leaveButton = () => h('button', { type: 'button', class: 'ghost', onclick: leaveRoom },
    spectating() ? 'เลิกดู' : 'ออกจากห้อง');

  /** ผู้ชมในห้องรอ (หลังหัวห้องกดเล่นอีกรอบ) เลือกเข้ามาเล่นได้ถ้ายังไม่เต็ม */
  function joinAsPlayer() {
    const full = state.players.length >= state.limits.maxPlayers;
    return h('button', {
      type: 'button',
      class: 'primary',
      'data-focus': 'join-player',
      disabled: full,
      onclick: () => join(state.code, read('localStorage', 'name') || '', toast),
    }, full ? 'ห้องเต็มแล้ว ดูต่อได้' : 'เข้าร่วมเป็นผู้เล่น');
  }

  // ---------- ห้องรอ ----------

  function copyLink(link) {
    const fallback = () => window.prompt('คัดลอกลิงก์นี้ส่งให้เพื่อน', link);
    if (!navigator.clipboard) return fallback();
    navigator.clipboard.writeText(link).then(() => toast('คัดลอกลิงก์แล้ว'), fallback);
  }

  function lobbyView() {
    const { limits, settings, players } = state;
    const link = `${location.origin}${location.pathname}?room=${state.code}`;
    const host = isHost();

    const select = (key, label, values, format, parse = Number) => h('label', { class: 'setting' }, label,
      h('select', {
        disabled: !host,
        'data-focus': `setting-${key}`,
        onchange: (e) => send('settings', { [key]: parse(e.target.value) }),
      }, values.map((v) => h('option', { value: v, selected: v === settings[key] }, format(v)))),
    );
    const enough = players.length >= limits.minPlayers;

    return h('div', { class: 'panel lobby' },
      watchNote(),
      h('p', { class: 'muted' }, 'รหัสห้อง'),
      h('div', { class: 'code' }, state.code),
      h('button', { type: 'button', onclick: () => copyLink(link) }, 'คัดลอกลิงก์ชวนเพื่อน'),
      h('h2', null, `ผู้เล่น ${players.length}/${limits.maxPlayers}`),
      h('ul', { class: 'players' }, players.map((p) => h('li', { class: p.connected ? '' : 'away' },
        h('span', null, displayName(p)),
        h('span', { class: 'tags' },
          p.id === state.hostId && h('em', null, 'หัวห้อง'),
          p.id === state.you && h('em', null, 'คุณ'),
          p.isBot && h('em', null, BOT_LEVELS[p.level]),
          !p.connected && h('em', null, 'หลุด'),
          (p.isBot || !p.connected) && host && h('button', {
            type: 'button',
            class: 'remove',
            'aria-label': `นำ ${p.name} ออก`,
            onclick: () => send('removeBot', { botId: p.id }),
          }, '✕'),
        ),
      ))),
      state.spectators > 0 && h('p', { class: 'muted' }, audience()),
      spectating() && joinAsPlayer(),
      host && h('div', { class: 'row' }, Object.entries(BOT_LEVELS).map(([level, label]) => h('button', {
        type: 'button',
        disabled: players.length >= limits.maxPlayers,
        onclick: () => send('addBot', { level }),
      }, `+ บอท${label}`))),
      select('startBullets', 'กระสุนเริ่มต้นต่อคน', bulletChoices(), (v) => `${v} นัด`),
      !settings.autoBullet && settings.startBullets < Rules.DEFAULT_SETTINGS.startBullets
        && h('p', { class: 'note' }, 'กระสุนน้อย เกมมักจบเพราะกระสุนหมดก่อนเหลือผู้รอดคนเดียว'),
      select('commandSeconds', 'เวลาเขียนคำสั่งยิง', limits.commandSeconds, (v) => `${v} วินาที`),
      select('turnOrder', 'ลำดับการยิง', limits.turnOrders, (v) => TURN_ORDERS[v], String),
      settingSwitches(settings, (key) => ({
        disabled: !host,
        'data-focus': `setting-${key}`,
        onchange: (e) => send('settings', { [key]: e.target.checked }),
      })),
      host
        ? h('button', { type: 'button', class: 'primary', disabled: !enough, onclick: () => send('start') }, enough ? 'เริ่มเกม' : `รอผู้เล่นอย่างน้อย ${limits.minPlayers} คน`)
        : h('p', { class: 'muted' }, 'รอหัวห้องกดเริ่มเกม…'),
      leaveButton(),
      rulesBox(false),
    );
  }

  // ---------- วางเรือ ----------

  /** ผู้ชมระหว่างวางเรือ: เห็นแค่ว่าใครพร้อมแล้ว */
  function watchPlacingView() {
    return h('div', { class: 'panel placing' },
      watchNote(),
      h('div', { class: 'status' }, h('strong', null, 'ผู้เล่นกำลังวางเรือ'), timer()),
      h('ul', { class: 'players' }, state.players.map((p) => h('li', { class: p.connected ? '' : 'away' },
        h('span', null, displayName(p)),
        h('span', { class: 'tags' }, h('em', null, p.ready ? '✓ พร้อมแล้ว' : 'กำลังวาง…'), !p.connected && h('em', null, 'หลุด')),
      ))),
      h('p', { class: 'muted' }, audience()),
      leaveButton(),
    );
  }

  function placingView() {
    if (spectating()) return watchPlacingView();
    const mine = me();
    const placedAt = (index) => fleet.find((s) => s.slot === index) || null;
    // เรือที่เซิร์ฟเวอร์ส่งกลับมาไม่มี slot ให้จับคู่ตามลำดับขนาด
    if (fleet.some((s) => s.slot === undefined)) {
      fleet = fleet.slice().sort((a, b) => b.size - a.size).map((s, slot) => ({ ...s, slot }));
    }

    const nextFree = () => {
      const index = Rules.FLEET.findIndex((_, i) => !placedAt(i));
      return index < 0 ? null : index;
    };

    function clickCell(cell) {
      const r = Math.floor(cell / Rules.SIZE);
      const c = cell % Rules.SIZE;
      const under = fleet.find((s) => Rules.cellsOf(s).includes(cell));
      if (under) { // หยิบเรือขึ้นมาย้าย
        fleet = fleet.filter((s) => s !== under);
        holding = under.slot;
        direction = under.size === 1 ? direction : under.dir;
        return render();
      }
      if (holding === null) return;
      const size = Rules.FLEET[holding];
      const dir = size === 1 ? 'h' : direction;
      // เลื่อนเข้ามาให้อยู่ในกระดานถ้ากดใกล้ขอบ
      const ship = {
        slot: holding,
        size,
        dir,
        r: dir === 'v' ? Math.min(r, Rules.SIZE - size) : r,
        c: dir === 'h' ? Math.min(c, Rules.SIZE - size) : c,
      };
      if (!Rules.canPlace(fleet, ship)) return toast('วางตรงนี้ไม่ได้ เรือทับกัน');
      fleet.push(ship);
      holding = nextFree();
      render();
    }

    const complete = fleet.length === Rules.FLEET.length;
    const waiting = state.players.filter((p) => !p.ready);

    const controls = mine.ready
      ? [
        h('p', { class: 'muted' }, `พร้อมแล้ว รอ ${waiting.map((p) => p.name).join(', ')}`),
        h('button', { type: 'button', onclick: () => send('unready', {}, () => { holding = null; }) }, 'แก้ตำแหน่งเรือ'),
      ]
      : [
        h('p', null, 'เลือกเรือ แล้วกดช่องบนกระดาน (กดเรือที่วางแล้วเพื่อย้าย)'),
        h('div', { class: 'tray' }, Rules.FLEET.map((size, i) => h('button', {
          type: 'button',
          class: `${holding === i ? 'holding' : ''}${placedAt(i) ? ' used' : ''}`,
          'aria-pressed': String(holding === i),
          'aria-label': `เรือขนาด ${size} ช่อง${placedAt(i) ? ' วางแล้ว' : ''}`,
          onclick: () => {
            fleet = fleet.filter((s) => s.slot !== i);
            holding = i;
            render();
          },
        }, Array.from({ length: size }, () => h('i'))))),
        h('div', { class: 'row' },
          h('button', { type: 'button', onclick: () => { direction = direction === 'h' ? 'v' : 'h'; render(); } }, direction === 'h' ? 'แนวนอน ↔' : 'แนวตั้ง ↕'),
          h('button', { type: 'button', onclick: () => { fleet = Rules.randomFleet().map((s, slot) => ({ ...s, slot })); holding = null; render(); } }, 'สุ่มวาง'),
          h('button', { type: 'button', onclick: () => { fleet = []; holding = 0; render(); } }, 'ล้าง'),
        ),
        h('button', {
          type: 'button',
          class: 'primary',
          disabled: !complete,
          onclick: () => send('place', { ships: fleet }),
        }, 'พร้อมแล้ว'),
        h('p', { class: 'muted' }, 'หมดเวลาแล้วยังไม่กดพร้อม ระบบจะสุ่มวางให้'),
      ];

    return h('div', { class: 'panel placing' },
      h('div', { class: 'status' }, h('strong', null, 'วางเรือของคุณ'), timer()),
      h('section', { class: 'board own' },
        boardGrid({ owner: mine.name, ships: fleet, onCell: mine.ready ? null : clickCell }),
        h('div', { class: 'info' }, h('span', { class: 'nametag' }, mine.name)),
      ),
      controls,
      state.spectators > 0 && h('p', { class: 'muted' }, audience()),
      leaveButton(),
    );
  }

  // ---------- ระหว่างเกม ----------

  function timer() {
    const el = h('span', { class: 'timer', role: 'timer' });
    tick(el);
    return el;
  }

  function tick(el) {
    if (deadline === null) return;
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    el.textContent = `⏱ ${seconds} วินาที`;
    el.classList.toggle('low', seconds <= 10);
  }
  setInterval(() => document.querySelectorAll('.timer').forEach(tick), 250);

  /** แปลงเหตุการณ์เป็นข้อความ */
  function describe(event, names) {
    const name = (id) => (id === state.you ? 'คุณ' : names[id] ?? player(id)?.name ?? '?');
    switch (event.type) {
      case 'round': return `— รอบที่ ${event.round} —${event.refill ? ' ทุกคนได้กระสุน +1' : ''}`;
      case 'reveal': return 'ทุกคนส่งคำสั่งแล้ว เริ่มเปิดคำสั่ง';
      case 'idle': return `รอบนี้ไม่มีใครยิง (ติดต่อกัน ${event.count}/${state.limits.idleRoundsToEnd})`;
      case 'open': return `เปิดคำสั่งของ ${name(event.shooterId)} — ยิง ${event.count} นัด`;
      case 'item': {
        const { icon, title } = ITEM_INFO[event.item];
        return `${icon} ${name(event.playerId)} ใช้${title} (จ่าย ${Rules.ITEMS[event.item].cost} นัด)`;
      }
      case 'left': return event.kicked
        ? `${name(event.playerId)} ถูกนำออกจากเกม (หลุดการเชื่อมต่อ)`
        : `${name(event.playerId)} ออกจากเกม`;
      case 'over': return 'จบเกม';
      case 'escape': return `🛸 ${name(event.playerId)} สละยาน ยานเล็กแตกตัวหนีจากยานใหญ่ (จ่าย ${state.limits.escapeCost} นัด)`;
      case 'wipe': {
        const gains = event.gains.map((g) => `${name(g.playerId)} +${g.points}`).join(', ');
        return `💥 ${name(event.shooterId)} เล็งครบทุกช่องของ ${name(event.target)} — ระเบิดทั้งกระดาน ${name(event.target)} ตกรอบ (คะแนน: ${gains})`;
      }
      case 'shot': {
        let text = `${name(event.shooterId)} ยิง${event.nuke ? ' ☄️ กระสุนทำลายล้างใส่' : ''} ${name(event.target)} ช่อง ${Rules.cellName(event.cell)} — `;
        if (event.result === 'blocked') {
          text += '🛡️ โล่ป้องกันไว้';
          if (event.transferred) text += ` กระสุนเป็นของ ${name(event.target)}`;
        } else if (event.result === 'hit') {
          text += `💥 โดน! +${event.points} คะแนน`;
          if (event.sunk) text += ` เรือขนาด ${event.sunk} จม`;
          if (event.eliminated) text += ` ${name(event.target)} ตกรอบ`;
          if (event.skipped) text += ` (ข้ามอีก ${event.skipped} นัดที่เล็งกระดานนี้)`;
        } else {
          text += event.repeat ? 'ช่องซ้ำ นับว่าพลาด' : 'พลาด';
          if (event.transferred) text += ` กระสุนเป็นของ ${name(event.target)}`;
        }
        return text;
      }
      default: return '';
    }
  }

  /** แถบประกาศผู้ชนะ มีเฉพาะตอนจบเกม ช่วงสั่งยิงและเปิดคำสั่งดูจากกระดานได้เลย */
  function winnerBar() {
    const winners = state.winnerIds.map((id) => player(id)?.name).filter(Boolean);
    return h('div', { class: 'status over' },
      h('div', null,
        h('strong', null, winners.length > 1 ? `🏆 เสมอกัน: ${winners.join(', ')}` : `🏆 ${winners[0] || '-'} ชนะ!`),
        h('p', null, WIN_REASONS[state.winReason]),
      ),
      rematchControl(),
    );
  }

  // ---------- ผลจบเกม ----------

  const WIN_REASONS = {
    last: 'รอดเป็นคนสุดท้าย',
    ammo: 'กระสุนหมดทุกคน ตัดสินจากช่องเรือที่เหลือ',
    idle: 'ไม่มีใครยิงหลายรอบติด ตัดสินจากช่องเรือที่เหลือ',
  };

  function rematchControl() {
    return isHost()
      ? h('button', { type: 'button', class: 'primary', onclick: () => send('rematch') }, 'เล่นอีกรอบ')
      : h('p', { class: 'muted' }, 'รอหัวห้องกดเล่นอีกรอบ');
  }

  const TROPHY = '<svg class="trophy" viewBox="0 0 120 120" aria-hidden="true">'
    + '<defs><linearGradient id="gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff3b0"/><stop offset="0.45" stop-color="#ffc933"/><stop offset="1" stop-color="#b8720a"/></linearGradient></defs>'
    + '<path d="M32 24H15c0 21 9 32 27 35M88 24h17c0 21-9 32-27 35" fill="none" stroke="url(#gold)" stroke-width="8" stroke-linecap="round"/>'
    + '<g fill="url(#gold)" stroke="#6b4204" stroke-width="2.5" stroke-linejoin="round">'
    + '<path d="M52 74h16v18H52z"/><path d="M40 90h40v11H40z"/><path d="M30 101h60v13H30z"/><path d="M29 12h62v30c0 21-13 36-31 36S29 63 29 42z"/></g>'
    + '<path fill="#fffbe6" d="M60 24l4.7 10.5 11.4 1.2-8.5 7.7 2.4 11.2L60 48.9l-10 5.7 2.4-11.2-8.5-7.7 11.4-1.2z"/></svg>';

  const resultDialog = document.getElementById('result');
  let resultClosed = false; // ปิดหน้าต่างผลของเกมนี้ไปแล้ว
  let resultKey = ''; // วาดเนื้อหาใหม่เฉพาะเมื่อข้อมูลที่แสดงเปลี่ยน
  // ปิดเพราะเริ่มเกมใหม่หรือออกจากห้อง ไม่นับว่าผู้เล่นปิดเอง
  resultDialog.addEventListener('close', () => { if (state?.phase === 'over') resultClosed = true; });

  function resultContent(won) {
    const winners = state.players.filter((p) => state.winnerIds.includes(p.id));
    const losers = state.players.filter((p) => !state.winnerIds.includes(p.id)).sort((a, b) => b.score - a.score);
    const draw = winners.length > 1;
    let verdict = '💀 คุณแพ้';
    if (won) verdict = draw ? '🤝 คุณเสมอ' : '🎉 คุณชนะ!';
    if (spectating()) verdict = null; // ผู้ชมไม่มีแพ้ชนะ
    return [
      svg(TROPHY),
      h('p', { class: 'result-label' }, draw ? 'เสมอกัน' : 'ผู้ชนะ'),
      h('h2', { id: 'result-title' }, winners.map(displayName).join(', ') || '-'),
      winners.length > 0 && h('p', { class: 'result-score' },
        draw ? winners.map((p) => `${p.name} ★ ${p.score}`).join(' · ') : `★ ${winners[0].score} คะแนน`),
      h('p', { class: 'muted' }, WIN_REASONS[state.winReason]),
      verdict && h('p', { class: `verdict ${won ? 'win' : 'lose'}` }, verdict),
      losers.length > 0 && h('ul', { class: 'losers', 'aria-label': 'ผู้แพ้' },
        losers.map((p) => h('li', null, `💀 ${p.id === state.you ? 'คุณ' : displayName(p)} แพ้ · ★ ${p.score}`))),
      h('div', { class: 'result-actions' },
        rematchControl(),
        h('button', { type: 'button', onclick: () => resultDialog.close() }, 'ดูกระดาน'),
      ),
    ].filter(Boolean);
  }

  /** เปิดหน้าต่างผลเมื่อเกมจบ และปิดเมื่อออกจากช่วงจบเกม */
  function syncResult() {
    if (state?.phase !== 'over') {
      resultClosed = false;
      resultKey = '';
      if (resultDialog.open) resultDialog.close();
      return;
    }
    if (resultClosed) return;
    const key = JSON.stringify([state.code, state.you, state.hostId, state.winnerIds, state.players.map((p) => [p.name, p.score])]);
    if (key !== resultKey) {
      resultKey = key;
      const won = state.winnerIds.includes(state.you);
      resultDialog.classList.toggle('lose', !won && !spectating());
      resultDialog.replaceChildren(...resultContent(won));
    }
    if (!resultDialog.open) resultDialog.showModal();
  }

  // ---------- ถามว่าจะเตะคนที่หลุดนานออกไหม ----------

  const askDialog = document.getElementById('ask');
  let askKey = ''; // วาดใหม่เฉพาะเมื่อคำถามเปลี่ยน ปุ่มจะได้ไม่ถูกสร้างซ้ำระหว่างกด

  const answerAbsent = (playerId, kick) => send('absent', { playerId, kick });

  // กด Esc ถือว่ารอต่อ
  askDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    const target = state?.askKick[0];
    if (target) answerAbsent(target.id, false);
  });

  /** เปิดคำถามเมื่อฉันเป็นคนตัดสินใจและมีคนหลุดนาน ถามทีละคน */
  function syncAsk() {
    const target = state?.askKick[0];
    if (!target) {
      askKey = '';
      if (askDialog.open) askDialog.close();
      return;
    }
    const gone = player(target.id);
    const playing = ['placing', 'command', 'reveal'].includes(state.phase) && gone.alive;
    const key = JSON.stringify([state.code, target, playing]);
    if (key !== askKey) {
      askKey = key;
      const kick = h('button', { type: 'button', class: 'primary', disabled: true, onclick: () => answerAbsent(target.id, true) }, 'เตะออก');
      // คำถามอาจเด้งขึ้นตรงที่กำลังกดอยู่ จึงหน่วงปุ่มเตะไว้ครู่หนึ่งกันกดพลาด
      setTimeout(() => { kick.disabled = false; }, 800);
      askDialog.replaceChildren(...[
        h('h2', { id: 'ask-title' }, `🔌 ${gone.name} หลุด`),
        h('p', null, `ไม่ได้เชื่อมต่อมา ${Math.max(target.minutes, state.limits.awayAskSeconds / 60)} นาทีแล้ว ต้องการเตะออกจากห้องไหม?`),
        playing && h('p', { class: 'note' }, 'ถ้าเตะออกระหว่างเกม คนนี้จะตกรอบ'),
        h('div', { class: 'result-actions' },
          h('button', { type: 'button', onclick: () => answerAbsent(target.id, false) },
            `รออีก ${state.limits.awayAskSeconds / 60} นาที`),
          kick,
        ),
      ].filter(Boolean));
    }
    if (!askDialog.open) askDialog.showModal();
  }

  function actionBar() {
    const mine = me();
    const notice = (text) => h('div', { class: 'actions' }, aimList(), h('span', null, text));
    if (!mine.alive) return notice('คุณตกรอบแล้ว รอดูต่อได้เลย');
    if (mine.bullets === 0 && !mine.item) return notice('คุณไม่มีกระสุนในรอบนี้');
    const used = mine.item ? ` + ${ITEM_INFO[mine.item.type].icon}` : '';
    if (mine.submitted) return notice(`✓ ส่งคำสั่งแล้ว (${selected.length} นัด${used}) รอคนอื่น`);
    const nuke = nukeAim() ? ' + ☄️' : '';
    const refilled = state.settings.autoBullet && state.round > 1;
    return h('div', { class: 'actions' },
      refilled && h('em', { class: 'refill' }, '+1 กระสุน'), // ติดมุมกรอบ ไม่กินที่ปุ่ม
      aimList(),
      h('div', { class: 'actions-row' },
        h('span', null, `เล็งแล้ว ${selected.length}/${mine.bullets} นัด`),
        h('button', {
          type: 'button',
          disabled: !selected.length,
          onclick: () => { selected = []; send('draft', { shots: [] }); render(); },
        }, 'ล้าง'),
        h('button', { type: 'button', class: 'primary', onclick: () => send('submit', { shots: selected }) },
          selected.length || nuke ? `ส่งคำสั่ง ${selected.length} นัด${nuke}` : 'ไม่ยิงรอบนี้'),
      ),
      shopRow(),
      escapeButton(),
    );
  }

  function gameView() {
    const mine = Math.max(0, state.players.findIndex((p) => p.id === state.you));
    // กระดานตัวเองขึ้นก่อน ที่เหลือเรียงตามลำดับที่นั่ง
    const ordered = [...state.players.slice(mine), ...state.players.slice(0, mine)];
    const allBoards = () => h('div', { class: 'boards' }, ordered.map(playerBoard));
    const ownBoard = () => !spectating() && fold(
      'own',
      'กระดานของคุณ',
      () => h('div', { class: 'solo' }, playerBoard(me())),
      `● ${me().bullets} · ยาน ${me().cellsLeft} ช่อง · ★ ${me().score}`,
    );

    let body;
    if (state.phase === 'command' && spectating()) {
      body = [h('div', { class: 'prompt' },
        h('p', null, '⌛ ผู้เล่นกำลังวางคำสั่ง'),
        h('p', null, `รอบที่ ${state.round} · `, timer()),
      ), allBoards()];
    } else if (state.phase === 'command') {
      let aiming = [targetStage(), actionBar()];
      if (escapeMode) aiming = [escapeStage(), escapeBar()];
      else if (itemMode) aiming = [itemMode === 'shield' ? targetStage() : itemStage(), itemBar()];
      body = [targetPicker(ordered), ...aiming, ownBoard()];
    } else if (state.phase === 'reveal') {
      body = [turnStrip(), revealStage(), ownBoard(), fold('all', 'กระดานทั้งหมด', allBoards)];
    } else {
      body = [fold('over', 'กระดานทั้งหมด', allBoards)];
    }

    const crowded = state.players.length >= 5 ? ' crowded' : '';
    // แถบคำสั่งที่มีปุ่มเพิ่ม ต้องย่อกระดานเป้าลงให้ยังอยู่ในจอเดียวกัน
    let extra = '';
    if (state.phase === 'command' && !spectating() && !escapeMode && !itemMode) {
      if (escapeOption()) extra += ' escape-ready';
      if (me().alive && !me().submitted) {
        if (me().item) extra += ' shop-used';
        else if (shopItems().length) extra += ' shop-ready';
      }
    }
    return h('div', { class: `game phase-${state.phase}${crowded}${extra}` },
      watchNote(),
      state.phase === 'over' && winnerBar(),
      body,
      fold('log', '📜 บันทึกเกม', () => h('div', { class: 'log' },
        h('ul', null, state.log.slice().reverse().map((e) => h('li', { class: e.type }, describe(e, e.names)))),
      )),
      h('div', { class: 'footer' },
        h('span', null, `ห้อง ${state.code}`, state.spectators > 0 && ` · 👁 ${state.spectators}`),
        leaveButton(),
      ),
    );
  }

  // ถ้าวาดหน้าใหม่ขณะนิ้วยังกดปุ่มอยู่ การกดนั้นจะหาย (บอทและเพื่อนส่งคำสั่งได้ทุกเมื่อ) จึงรอให้ปล่อยก่อน
  let pressing = false;
  let renderPending = false;
  let releaseTimer = null;
  const release = (delay) => {
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      pressing = false;
      if (renderPending) render();
    }, delay);
  };
  root.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('button')) return;
    pressing = true;
    release(1500); // กันค้างถ้าไม่ได้รับเหตุการณ์ปล่อย
  }, true);
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, () => { if (pressing) release(60); }, true);
  }

  function render() {
    if (pressing) {
      renderPending = true;
      return;
    }
    renderPending = false;
    let view;
    if (!state) view = homeView();
    else if (state.phase === 'lobby') view = lobbyView();
    else if (state.phase === 'placing') view = placingView();
    else view = gameView();

    // คง focus ของปุ่มเดิมหลังวาดใหม่ (สำหรับคนเล่นด้วยคีย์บอร์ด)
    const focusKey = document.activeElement?.dataset?.focus;
    document.body.dataset.screen = state ? state.phase : 'home';
    // รายการที่เลื่อนได้ ต้องอยู่ตำแหน่งเดิมหลังวาดใหม่
    const scrollers = ['.aims', '.log ul'].map((selector) => {
      const el = root.querySelector(selector);
      return [selector, el?.scrollLeft || 0, el?.scrollTop || 0];
    });
    root.replaceChildren(view);
    for (const [selector, left, top] of scrollers) root.querySelector(selector)?.scrollTo(left, top);
    if (focusKey) root.querySelector(`[data-focus="${focusKey}"]`)?.focus({ preventScroll: true });
    if (scrollAfterRender) {
      // ตอนเล็ง ดันกระดานขึ้นชิดขอบบน ให้แถบคำสั่งใต้กระดานอยู่ในจอด้วย
      const block = state?.phase === 'command' && scrollAfterRender === '.stage' ? 'start' : 'nearest';
      root.querySelector(scrollAfterRender)?.scrollIntoView({ block, behavior: 'smooth' });
      scrollAfterRender = null;
    }
    syncResult();
    syncAsk(); // เปิดทีหลังจึงอยู่บนหน้าต่างผลเกม
  }

  applyEffects();
  if (urlCode()) homeTab = 'start'; // เข้ามาจากลิงก์ชวน
  render();
})();
