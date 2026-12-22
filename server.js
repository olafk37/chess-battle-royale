const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const BOARD_SIZE = 128;
const MAX_ROOM_PLAYERS = 100;
const MAX_CONTESTANTS = 60;
const GEM_COUNT = 360;
const MAX_AIRDROPS = 3;
const AIRDROP_RATIOS = [0.7, 0.4, 0.2];
const ZONE_RATIOS = [1.0, 0.7, 0.4, 0.2, 0.1, 0.05];
const TICK_MS = 100;

const PAWN_CD = 1000;
const BASE_CD = 1500;
const LONG_RANGE_CD = 2000;
const KNIGHT_MIN_CD = 500;
const PROMOTE_XP = 100;
const STEP_UPGRADE_XP = 30;
const PROMOTE_OVERFLOW_LOSS = 0; // 升變溢位經驗 100% 保留

app.use(express.static(path.join(__dirname, '..', 'client')));

const rooms = new Map();
let roomSeq = 1;

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function keyOf(x, y) {
  return `${x},${y}`;
}
function ratioToSize(ratio) {
  const raw = Math.round(BOARD_SIZE * ratio);
  return Math.max(4, raw % 2 === 0 ? raw : raw + 1);
}

function createRoomRecord(name, password = '', hostId = null) {
  const id = `room_${roomSeq++}`;
  const room = {
    id,
    name: String(name || '').trim().slice(0, 24) || `房間 #${roomSeq - 1}`,
    password: String(password || ''),
    hostId,
    phase: 'lobby',
    fillAiEnabled: true,
    fillTimer: null,
    tickTimer: null,
    players: [],
    match: null
  };
  rooms.set(id, room);
  return room;
}

function getContestantRoster(room) {
  const humans = room.players
    .filter(p => p.zone === 'contestant')
    .map(p => ({
      id: p.id,
      name: p.name,
      isBot: false,
      isHost: p.id === room.hostId,
      role: room.phase === 'playing' ? 'player' : 'pending'
    }));
  const bots = room.match
    ? room.match.entities
      .filter(e => e.isBot)
      .map(e => ({ id: e.id, name: e.name, isBot: true, isHost: false, role: 'player' }))
    : [];
  return [...humans, ...bots];
}

function getRoomsSummary() {
  return Array.from(rooms.values()).map(r => {
    const host = r.players.find(p => p.id === r.hostId);
    return {
      id: r.id,
      name: r.name,
      hostName: host ? host.name : '主持人',
      hasPassword: Boolean(r.password),
      phase: r.phase,
      total: r.players.length,
      maxPlayers: MAX_ROOM_PLAYERS,
      contestants: getContestantRoster(r).length,
      maxContestants: MAX_CONTESTANTS,
      fillAiEnabled: r.fillAiEnabled
    };
  });
}

function broadcastRoomsList() {
  io.emit('rooms_list', getRoomsSummary());
}

function broadcastRoomState(room) {
  const roster = getContestantRoster(room);
  io.to(room.id).emit('room_state', {
    roomId: room.id,
    roomName: room.name,
    hostId: room.hostId,
    phase: room.phase,
    fillAiEnabled: room.fillAiEnabled,
    maxPlayers: MAX_ROOM_PLAYERS,
    maxContestants: MAX_CONTESTANTS,
    contestantsCount: roster.length,
    contestantRoster: roster,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      zone: p.zone,
      role: p.role || 'pending',
      isHost: p.id === room.hostId
    }))
  });
}

function clearRoomTimers(room) {
  if (room.fillTimer) { clearInterval(room.fillTimer); room.fillTimer = null; }
  if (room.tickTimer) { clearInterval(room.tickTimer); room.tickTimer = null; }
}

function generateMapFeatures() {
  const obstacles = new Set();
  const center = (BOARD_SIZE - 1) / 2;
  const sizes = [[1, 1], [1, 2], [2, 1], [2, 2], [2, 3], [3, 2]];
  let placed = 0, attempts = 0;
  while (placed < 220 && attempts < 2500) {
    attempts++;
    const [w, h] = sizes[randInt(0, sizes.length - 1)];
    const x0 = randInt(0, BOARD_SIZE - w);
    const y0 = randInt(0, BOARD_SIZE - h);
    let hitsCenter = false;
    for (let dx = 0; dx < w && !hitsCenter; dx++) {
      for (let dy = 0; dy < h; dy++) {
        if (Math.abs((x0 + dx) - center) <= 2 && Math.abs((y0 + dy) - center) <= 2) hitsCenter = true;
      }
    }
    if (hitsCenter) continue;
    for (let dx = 0; dx < w; dx++) for (let dy = 0; dy < h; dy++) obstacles.add(keyOf(x0 + dx, y0 + dy));
    placed++;
  }

  const lightSources = [];
  let lAttempts = 0;
  while (lightSources.length < 38 && lAttempts < 3000) {
    lAttempts++;
    const x = randInt(4, BOARD_SIZE - 5);
    const y = randInt(4, BOARD_SIZE - 5);
    if (obstacles.has(keyOf(x, y))) continue;
    if (lightSources.some(ls => Math.hypot(ls.x - x, ls.y - y) < 11)) continue;
    lightSources.push({ x, y, size: Math.random() < 0.55 ? 3 : 5 });
  }
  return { obstacles, lightSources };
}

function isInsideZone(x, y, size) {
  if (size <= 0 || x < 0 || y < 0 || x >= BOARD_SIZE || y >= BOARD_SIZE) return false;
  const half = size / 2;
  const c = BOARD_SIZE / 2;
  return x >= c - half && x < c + half && y >= c - half && y < c + half;
}

function getMasteryCap(type) {
  if (type === 'knight') return 150;
  if (type === 'bishop' || type === 'rook') return 150;
  return 150;
}

function getCooldownMs(ent) {
  if (ent.type === 'pawn') return PAWN_CD;
  if (ent.type === 'queen') return BASE_CD;
  if (ent.type === 'knight') {
    const steps = Math.floor((ent.masteryXp || 0) / STEP_UPGRADE_XP);
    return Math.max(KNIGHT_MIN_CD, BASE_CD - steps * 200);
  }
  return LONG_RANGE_CD;
}

function getPieceRanges(ent) {
  if (ent.type === 'pawn') return { straight: 1, diag: 1, maxRange: 1 };
  if (ent.type === 'knight') return { straight: 0, diag: 0, maxRange: 2 };
  if (ent.type === 'queen') return { straight: 7, diag: 7, maxRange: 7 };
  const bonus = Math.floor((ent.masteryXp || 0) / STEP_UPGRADE_XP);
  if (ent.type === 'bishop') return { straight: 0, diag: Math.min(7, 2 + bonus), maxRange: Math.min(7, 2 + bonus) };
  if (ent.type === 'rook') return { straight: Math.min(7, 2 + bonus), diag: 0, maxRange: Math.min(7, 2 + bonus) };
  return { straight: 1, diag: 1, maxRange: 1 };
}

function findFreeTile(match, occupied = new Set()) {
  for (let i = 0; i < 400; i++) {
    const x = randInt(2, BOARD_SIZE - 3);
    const y = randInt(2, BOARD_SIZE - 3);
    const k = keyOf(x, y);
    if (!match.obstacles.has(k) && !occupied.has(k) && isInsideZone(x, y, match.activeZoneSize)) {
      return { x, y };
    }
  }
  return { x: 64, y: 64 };
}

function buildGemOccupiedSet(match, extraOccupied = new Set()) {
  const occ = new Set(match.obstacles);
  for (const k of extraOccupied) occ.add(k);
  for (const e of match.entities) if (e.alive) occ.add(keyOf(e.x, e.y));
  for (const a of match.airdrops) occ.add(keyOf(a.x, a.y));
  for (const g of match.gems) occ.add(keyOf(g.x, g.y));
  return occ;
}

function setupNextShrinkStage(match, withDelay = false) {
  if (match.zoneStageIndex >= ZONE_RATIOS.length - 1) {
    match.zonePhase = 'final_wait';
    match.phaseTimer = 10.0;
    match.targetZoneSize = 0;
    match.warningBandThickness = 0;
    io.to(match.roomId).emit('feed_event', { text: '⏳ 毒圈已縮至最小！10 秒後逐步縮至 0×0！', isAirdrop: true });
    return;
  }
  const nextSize = Math.max(4, ratioToSize(ZONE_RATIOS[match.zoneStageIndex + 1]));
  const delta = Math.max(0, match.activeZoneSize - nextSize);
  match.targetZoneSize = nextSize;
  match.warningBandThickness = Math.max(1, Math.min(delta, Math.ceil(delta * 0.25)));
  match.zonePhase = withDelay ? 'delay' : 'yellow';
  match.phaseTimer = withDelay ? 15.0 : 5.0;
  match.shrinkAccumulator = 0;
}

function getWarningBoxSize(match) {
  if (['done', 'final_wait', 'final_shrinking'].includes(match.zonePhase) || match.activeZoneSize <= match.targetZoneSize) {
    return match.activeZoneSize;
  }
  return Math.max(match.targetZoneSize, match.activeZoneSize - match.warningBandThickness);
}

function getValidMoves(match, ent) {
  const moves = [], ranges = getPieceRanges(ent);
  const tryAdd = (nx, ny) => {
    if (match.obstacles.has(keyOf(nx, ny))) return false;
    if (nx < 0 || ny < 0 || nx >= BOARD_SIZE || ny >= BOARD_SIZE) {
      moves.push({ x: nx, y: ny, isEnemy: false, isHazard: true });
      return false;
    }
    const target = match.entities.find(e => e.alive && e.x === nx && e.y === ny);
    moves.push({ x: nx, y: ny, isEnemy: !!target, isHazard: !isInsideZone(nx, ny, match.activeZoneSize) });
    return !target;
  };
  if (ent.type === 'pawn') {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (dx || dy) tryAdd(ent.x + dx, ent.y + dy);
  } else if (ent.type === 'knight') {
    [[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]].forEach(([dx, dy]) => tryAdd(ent.x + dx, ent.y + dy));
  } else {
    if (ent.type === 'queen') for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (dx || dy) tryAdd(ent.x + dx, ent.y + dy);
    if (ranges.straight > 0) [[1,0],[-1,0],[0,1],[0,-1]].forEach(([dx, dy]) => {
      for (let s = 1; s <= ranges.straight; s++) if (!tryAdd(ent.x + dx * s, ent.y + dy * s)) break;
    });
    if (ranges.diag > 0) [[1,1],[1,-1],[-1,1],[-1,-1]].forEach(([dx, dy]) => {
      for (let s = 1; s <= ranges.diag; s++) if (!tryAdd(ent.x + dx * s, ent.y + dy * s)) break;
    });
  }
  return moves;
}

function gainXp(match, ent, amount) {
  if (ent.tier === 1) {
    ent.xp += amount;
    if (ent.xp >= PROMOTE_XP && !ent.isBot && ent.alive && !ent.pendingPromo) {
      ent.pendingPromo = true;
      io.to(ent.id).emit('promo_available');
    } else if (ent.xp >= PROMOTE_XP && ent.isBot) {
      const overflow = Math.max(0, ent.xp - PROMOTE_XP);
      const nextType = ['knight', 'bishop', 'rook'][randInt(0, 2)];
      ent.type = nextType;
      ent.tier = 2;
      ent.xp = PROMOTE_XP;
      ent.masteryXp = Math.min(getMasteryCap(nextType), overflow * (1 - PROMOTE_OVERFLOW_LOSS));
    }
  } else {
    ent.masteryXp = Math.min(getMasteryCap(ent.type), (ent.masteryXp || 0) + amount);
  }
}

function eliminateEntity(room, match, ent, reason) {
  if (!ent.alive) return;
  ent.alive = false;
  io.to(room.id).emit('feed_event', { text: `☠️ ${ent.name} ${reason}`, isAirdrop: false });
  if (!ent.isBot) {
    const p = room.players.find(pl => pl.id === ent.id);
    if (p) p.role = 'spectator';
    io.to(ent.id).emit('player_eliminated', {
      reason,
      kills: ent.kills,
      rank: match.entities.filter(e => e.alive).length + 1
    });
  }
}

function tryMoveEntity(room, match, ent, tx, ty, now) {
  if (!ent.alive || match.introPhase !== 'playing' || match.obstacles.has(keyOf(tx, ty))) return false;
  if (now - ent.lastMove < getCooldownMs(ent)) return false;
  ent.x = tx;
  ent.y = ty;
  ent.lastMove = now;

  if (tx < 0 || ty < 0 || tx >= BOARD_SIZE || ty >= BOARD_SIZE) {
    eliminateEntity(room, match, ent, '踩出棋盤邊界淘汰！');
    return true;
  }
  if (!isInsideZone(tx, ty, match.activeZoneSize)) {
    eliminateEntity(room, match, ent, '踏入毒圈淘汰！');
    return true;
  }

  const target = match.entities.find(e => e.alive && e.id !== ent.id && e.x === tx && e.y === ty);
  if (target) {
    target.alive = false;
    ent.kills++;
    const xpGain = target.type === 'queen' ? 180 : (target.type === 'pawn' ? 40 : 80);
    gainXp(match, ent, xpGain);
    io.to(room.id).emit('feed_event', { text: `${ent.name} 擊殺 ${target.name}`, isAirdrop: false });
    if (!target.isBot) {
      const p = room.players.find(pl => pl.id === target.id);
      if (p) p.role = 'spectator';
      io.to(target.id).emit('player_eliminated', {
        reason: `被 ${ent.name} 擊殺`,
        kills: target.kills,
        rank: match.entities.filter(e => e.alive).length + 1
      });
    }
  }

  const dropIdx = match.airdrops.findIndex(a => a.x === tx && a.y === ty);
  if (dropIdx !== -1 && ent.type !== 'queen') {
    match.airdrops.splice(dropIdx, 1);
    ent.type = 'queen';
    ent.tier = 3;
    ent.masteryXp = 0;
    io.to(room.id).emit('feed_event', { text: `👑 ${ent.name} 拾取空投，變身為【皇后】！`, isAirdrop: true });
  }

  const gemIdx = match.gems.findIndex(g => g.x === tx && g.y === ty);
  if (gemIdx !== -1) {
    const gem = match.gems[gemIdx];
    match.gems.splice(gemIdx, 1);
    gainXp(match, ent, gem.xp);
    const gemOcc = buildGemOccupiedSet(match);
    const next = findFreeTile(match, gemOcc);
    const isBig = Math.random() < 0.07;
    match.gems.push({ x: next.x, y: next.y, isBig, xp: isBig ? 50 : 10 });
  }
  return true;
}

function checkAndSpawnAirdrops(room, match, now) {
  for (const ratio of AIRDROP_RATIOS) {
    if (match.airdropsSpawned >= MAX_AIRDROPS || match.triggeredDropRatios.has(ratio)) continue;
    if (match.activeZoneSize <= ratioToSize(ratio)) {
      match.triggeredDropRatios.add(ratio);
      const pos = findFreeTile(match);
      match.airdropsSpawned++;
      match.airdrops.push({ x: pos.x, y: pos.y, spawnedAt: now });
      io.to(room.id).emit('feed_event', {
        text: `👑 安全區 ${Math.round(ratio * 100)}% 投放皇后空投 (${match.airdropsSpawned}/${MAX_AIRDROPS})！`,
        isAirdrop: true
      });
    }
  }
}

function updateMatchTick(room) {
  const match = room.match;
  if (!match || room.phase !== 'playing') return;
  const now = Date.now();
  const dt = TICK_MS / 1000;

  if (match.introPhase === 'roulette') {
    match.rouletteElapsed += dt;
    if (match.rouletteElapsed >= 2.6) {
      match.introPhase = 'countdown';
      match.countdownSec = 3.0;
    }
  } else if (match.introPhase === 'countdown') {
    match.countdownSec -= dt;
    if (match.countdownSec <= 0) {
      match.introPhase = 'playing';
      io.to(room.id).emit('feed_event', { text: '⚔️ 對局正式開始！', isAirdrop: true });
    }
  } else if (!match.finished) {
    if (match.isOvercastRain) {
      if (match.lightningElapsed >= 0) {
        match.lightningElapsed += dt;
        if (match.lightningElapsed >= 1.45) {
          match.lightningElapsed = -1;
          match.lightningBolt = null;
        }
      } else {
        match.nextLightningIn -= dt;
        if (match.nextLightningIn <= 0) {
          match.lightningElapsed = 0;
          match.nextLightningIn = 11 + Math.random() * 10;
          const sx = BOARD_SIZE / 2 + (Math.random() - 0.5) * Math.max(8, match.activeZoneSize * 0.6);
          const sy = BOARD_SIZE / 2 + (Math.random() - 0.5) * Math.max(8, match.activeZoneSize * 0.6);
          match.lightningBolt = {
            x: sx, y: sy,
            pts: Array.from({ length: 11 }, (_, i) => ({
              x: sx + (Math.random() - 0.5) * 3.2,
              y: Math.max(0, sy - 26) + (i / 10) * 26
            }))
          };
          io.to(room.id).emit('feed_event', { text: '⚡ 雷電轟鳴！', isAirdrop: true });
        }
      }
    }

    if (match.zonePhase !== 'done') {
      if (['delay', 'yellow', 'red', 'final_wait'].includes(match.zonePhase)) {
        match.phaseTimer -= dt;
        if (match.phaseTimer <= 0) {
          if (match.zonePhase === 'delay') { match.zonePhase = 'yellow'; match.phaseTimer = 5.0; }
          else if (match.zonePhase === 'yellow') { match.zonePhase = 'red'; match.phaseTimer = 3.0; }
          else if (match.zonePhase === 'red') { match.zonePhase = 'shrinking'; match.shrinkAccumulator = 0; }
          else { match.zonePhase = 'final_shrinking'; match.targetZoneSize = 0; match.shrinkAccumulator = 0; }
        }
      } else {
        const rate = match.zonePhase === 'final_shrinking' ? 3.5 : (match.zoneStageIndex === 0 ? 0.5 : (match.zoneStageIndex === 1 ? 1.0 : 2.0));
        match.shrinkAccumulator += dt * rate;
        let stepped = false;
        while (match.shrinkAccumulator >= 1 && match.activeZoneSize > match.targetZoneSize) {
          match.shrinkAccumulator -= 1;
          match.activeZoneSize = Math.max(match.targetZoneSize, match.activeZoneSize - 2);
          stepped = true;
          checkAndSpawnAirdrops(room, match, now);
        }
        if (stepped) {
          match.entities.forEach(e => {
            if (e.alive && !isInsideZone(e.x, e.y, match.activeZoneSize)) {
              eliminateEntity(room, match, e, `被縮圈 (${match.activeZoneSize}×${match.activeZoneSize}) 淘汰！`);
            }
          });
          match.gems = match.gems.filter(g => isInsideZone(g.x, g.y, match.activeZoneSize));
          match.airdrops = match.airdrops.filter(a => isInsideZone(a.x, a.y, match.activeZoneSize));
        }
        if (match.activeZoneSize <= match.targetZoneSize) {
          if (match.zonePhase === 'final_shrinking') {
            match.zonePhase = 'done';
            match.entities.forEach(e => { if (e.alive) eliminateEntity(room, match, e, '決賽圈 0×0 吞噬淘汰！'); });
          } else {
            match.zoneStageIndex++;
            setupNextShrinkStage(match, false);
          }
        }
      }
    }

    const safeSize = getWarningBoxSize(match);
    for (const bot of match.entities) {
      if (!bot.isBot || !bot.alive || now < bot.aiNextThink) continue;
      bot.aiNextThink = now + 650 + randInt(0, 750);
      const moves = getValidMoves(match, bot);
      if (!moves.length) continue;
      const safeMoves = moves.filter(m => !m.isHazard && isInsideZone(m.x, m.y, safeSize));
      const pool = safeMoves.length ? safeMoves : moves.filter(m => m.x >= 0 && m.y >= 0 && m.x < BOARD_SIZE && m.y < BOARD_SIZE);
      if (!pool.length) continue;
      const killMove = pool.find(m => m.isEnemy);
      if (killMove) { tryMoveEntity(room, match, bot, killMove.x, killMove.y, now); continue; }
      const gemMove = pool.find(m => match.gems.some(g => g.x === m.x && g.y === m.y));
      if (gemMove) { tryMoveEntity(room, match, bot, gemMove.x, gemMove.y, now); continue; }
      const c = (BOARD_SIZE - 1) / 2;
      pool.sort((a, b) => Math.hypot(a.x - c, a.y - c) - Math.hypot(b.x - c, b.y - c));
      tryMoveEntity(room, match, bot, pool[0].x, pool[0].y, now);
    }

    const alive = match.entities.filter(e => e.alive);
    if (alive.length === 1 && !match.finished) {
      match.finished = true;
      io.to(room.id).emit('match_winner', { winner: alive[0] });
    }
  }

  io.to(room.id).emit('state_tick', {
    introPhase: match.introPhase,
    rouletteElapsed: match.rouletteElapsed,
    rouletteTargetAngle: match.rouletteTargetAngle,
    countdownSec: match.countdownSec,
    isOvercastRain: match.isOvercastRain,
    lightningElapsed: match.lightningElapsed,
    lightningBolt: match.lightningBolt,
    zoneStageIndex: match.zoneStageIndex,
    activeZoneSize: match.activeZoneSize,
    targetZoneSize: match.targetZoneSize,
    zonePhase: match.zonePhase,
    phaseTimer: match.phaseTimer,
    warningBoxSize: getWarningBoxSize(match),
    airdropsSpawned: match.airdropsSpawned,
    maxAirdrops: MAX_AIRDROPS,
    entities: match.entities.map(e => ({
      id: e.id, name: e.name, isBot: e.isBot, x: e.x, y: e.y, type: e.type,
      tier: e.tier, xp: e.xp, masteryXp: e.masteryXp, kills: e.kills, alive: e.alive, lastMove: e.lastMove
    })),
    gems: match.gems,
    airdrops: match.airdrops
  });
}

function removeFromCurrentRoom(socket, emitLeft = false) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  socket.leave(roomId);
  socket.data.roomId = null;
  if (!room) return;

  const wasHost = room.hostId === socket.id;
  if (wasHost && room.phase === 'playing') {
    // 主持人離開時立即終止對局，所有仍在房間的玩家回到房間畫面。
    clearRoomTimers(room);
    room.phase = 'lobby';
    room.match = null;
    room.players.forEach(p => { p.role = 'pending'; });
    io.to(room.id).emit('room_error', '主持人已離開，對局已中止，所有玩家已返回房間。');
    io.to(room.id).emit('returned_to_room');
  }

  room.players = room.players.filter(p => p.id !== socket.id);
  if (room.match) room.match.entities = room.match.entities.filter(e => e.id !== socket.id);
  if (wasHost) room.hostId = room.players[0]?.id || null;

  if (room.players.length === 0) {
    clearRoomTimers(room);
    rooms.delete(room.id);
  } else {
    broadcastRoomState(room);
  }
  broadcastRoomsList();
  if (emitLeft) socket.emit('left_room');
}

function enterRoom(socket, room, name) {
  if (room.phase === 'playing') return socket.emit('room_error', '此房間已開始遊戲，暫不開放加入');
  if (room.players.length >= MAX_ROOM_PLAYERS) return socket.emit('room_error', '此房間已達 100 人上限');
  removeFromCurrentRoom(socket, false);
  socket.join(room.id);
  socket.data.roomId = room.id;

  const isPlaying = room.phase === 'playing';
  const player = {
    id: socket.id,
    name: String(name || '').trim().slice(0, 16) || `玩家#${socket.id.slice(0, 4)}`,
    zone: 'waiting',
    role: isPlaying ? 'spectator' : 'pending'
  };
  room.players.push(player);

  socket.emit('joined_room', { id: socket.id, roomId: room.id, roomName: room.name, hostId: room.hostId, phase: room.phase });
  if (isPlaying && room.match) {
    socket.emit('match_started', {
      roomName: room.name,
      role: player.role,
      obstacles: Array.from(room.match.obstacles),
      lightSources: room.match.lightSources,
      isOvercastRain: room.match.isOvercastRain,
      rouletteTargetAngle: room.match.rouletteTargetAngle,
      maxContestants: MAX_CONTESTANTS
    });
  }
  broadcastRoomState(room);
  broadcastRoomsList();
}

io.on('connection', (socket) => {
  socket.emit('rooms_list', getRoomsSummary());

  socket.on('create_room', (p = {}) => {
    const room = createRoomRecord(p.roomName, p.password, socket.id);
    enterRoom(socket, room, p.name);
  });

  socket.on('join_room', (p = {}) => {
    const room = rooms.get(String(p.roomId || ''));
    if (!room) return socket.emit('room_error', '找不到該房間');
    if (room.password && room.password !== String(p.password || '').trim()) return socket.emit('room_error', '房間密碼錯誤');
    enterRoom(socket, room, p.name);
  });

  socket.on('leave_room', () => removeFromCurrentRoom(socket, true));

  socket.on('switch_zone', (zone) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player || !['waiting', 'contestant', 'gm'].includes(zone)) return;
    if (zone === 'gm' && socket.id !== room.hostId) return socket.emit('room_error', '只有主持人可以進入 GM 區');
    if (zone === 'contestant' && player.zone !== 'contestant' && getContestantRoster(room).length >= MAX_CONTESTANTS) {
      return socket.emit('room_error', '參賽區已達 60 人上限');
    }
    player.zone = zone;
    player.role = room.phase === 'playing' ? (zone === 'contestant' ? 'player' : 'spectator') : 'pending';
    broadcastRoomState(room);
    broadcastRoomsList();
  });

  socket.on('host_move_zone', ({ targetId, zone } = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || socket.id !== room.hostId || !['waiting', 'contestant'].includes(zone)) return;
    const target = room.players.find(p => p.id === targetId);
    if (!target) return;
    if (zone === 'contestant' && target.zone !== 'contestant' && getContestantRoster(room).length >= MAX_CONTESTANTS) {
      return socket.emit('room_error', '參賽區已達 60 人上限');
    }
    target.zone = zone;
    target.role = room.phase === 'playing' ? (zone === 'contestant' ? 'player' : 'spectator') : 'pending';
    broadcastRoomState(room);
    broadcastRoomsList();
  });

  socket.on('kick_player', (targetId) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || socket.id !== room.hostId || targetId === socket.id) return;
    room.players = room.players.filter(p => p.id !== targetId);
    if (room.match) room.match.entities = room.match.entities.filter(e => e.id !== targetId);
    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) { targetSocket.leave(room.id); targetSocket.data.roomId = null; targetSocket.emit('kicked_from_room', '你已被主持人踢出房間'); }
    broadcastRoomState(room);
    broadcastRoomsList();
  });

  socket.on('set_fill_ai', (enabled) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || socket.id !== room.hostId) return;
    room.fillAiEnabled = Boolean(enabled);
    broadcastRoomState(room);
    broadcastRoomsList();
  });

  socket.on('start_match', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || socket.id !== room.hostId) return;

    const hasHumanContestant = room.players.some(p => p.zone === 'contestant');
    if (!hasHumanContestant && !room.fillAiEnabled) {
      return socket.emit('room_error', '參賽區沒有玩家，請先切到參賽區或開啟「補齊 AI」');
    }

    clearRoomTimers(room);

    const { obstacles, lightSources } = generateMapFeatures();
    const isOvercastRain = Math.random() < 0.5;
    const landingOffset = isOvercastRain
      ? (180 - (25 + Math.random() * 130))
      : (360 - (25 + Math.random() * 130));
    const rouletteTargetAngle = 5 * 360 + landingOffset;

    const match = {
      roomId: room.id,
      obstacles,
      lightSources,
      isOvercastRain,
      rouletteElapsed: 0,
      rouletteTargetAngle,
      countdownSec: 3.0,
      introPhase: 'roulette',
      finished: false,
      zoneStageIndex: 0,
      activeZoneSize: BOARD_SIZE,
      targetZoneSize: BOARD_SIZE,
      zonePhase: 'delay',
      phaseTimer: 15.0,
      shrinkAccumulator: 0,
      warningBandThickness: 0,
      airdropsSpawned: 0,
      triggeredDropRatios: new Set(),
      airdrops: [],
      gems: [],
      entities: [],
      nextLightningIn: 10 + Math.random() * 8,
      lightningElapsed: -1,
      lightningBolt: null
    };
    setupNextShrinkStage(match, true);

    const occupied = new Set(obstacles);
    room.players.forEach(p => {
      if (p.zone === 'contestant') {
        p.role = 'player';
        const pos = findFreeTile(match, occupied);
        occupied.add(keyOf(pos.x, pos.y));
        match.entities.push({
          id: p.id, name: p.name, isBot: false, x: pos.x, y: pos.y,
          type: 'pawn', tier: 1, xp: 0, masteryXp: 0, kills: 0, alive: true, lastMove: 0, pendingPromo: false
        });
      } else {
        p.role = 'spectator';
      }
    });

    let botSeq = 1;
    if (room.fillAiEnabled) {
      const initialBots = Math.min(12, Math.max(0, MAX_CONTESTANTS - match.entities.length));
      for (let i = 0; i < initialBots; i++) {
        const pos = findFreeTile(match, occupied);
        occupied.add(keyOf(pos.x, pos.y));
        const num = botSeq++;
        match.entities.push({
          id: `ai_${num}_${Date.now()}`, name: `ai${num}`, isBot: true, x: pos.x, y: pos.y,
          type: 'pawn', tier: 1, xp: 0, masteryXp: 0, kills: 0, alive: true, lastMove: 0, aiNextThink: Date.now() + 2500
        });
      }
    }

    const gemOcc = buildGemOccupiedSet(match, occupied);
    for (let i = 0; i < GEM_COUNT; i++) {
      const pos = findFreeTile(match, gemOcc);
      gemOcc.add(keyOf(pos.x, pos.y));
      const isBig = Math.random() < 0.07;
      match.gems.push({ x: pos.x, y: pos.y, isBig, xp: isBig ? 50 : 10 });
    }

    room.match = match;
    room.phase = 'playing';

    room.players.forEach(p => {
      io.to(p.id).emit('match_started', {
        roomName: room.name,
        role: p.role,
        obstacles: Array.from(obstacles),
        lightSources,
        isOvercastRain,
        rouletteTargetAngle,
        maxContestants: MAX_CONTESTANTS
      });
    });

    broadcastRoomState(room);
    broadcastRoomsList();
    updateMatchTick(room);

    if (room.fillAiEnabled) {
      room.fillTimer = setInterval(() => {
        if (room.phase !== 'playing' || !room.match) { clearInterval(room.fillTimer); room.fillTimer = null; return; }
        if (getContestantRoster(room).length >= MAX_CONTESTANTS) { clearInterval(room.fillTimer); room.fillTimer = null; return; }
        const batch = Math.min(4, MAX_CONTESTANTS - getContestantRoster(room).length);
        for (let i = 0; i < batch; i++) {
          const pos = findFreeTile(match, occupied);
          occupied.add(keyOf(pos.x, pos.y));
          const num = botSeq++;
          match.entities.push({
            id: `ai_${num}_${Date.now()}`, name: `ai${num}`, isBot: true, x: pos.x, y: pos.y,
            type: 'pawn', tier: 1, xp: 0, masteryXp: 0, kills: 0, alive: true, lastMove: 0, aiNextThink: Date.now() + 2500
          });
        }
        broadcastRoomState(room);
        broadcastRoomsList();
      }, 140);
    }

    room.tickTimer = setInterval(() => updateMatchTick(room), TICK_MS);
  });

  // 所有人都能按「回房間」：非主持人只讓自己回房間畫面；主持人按才強制全房回到房間
  socket.on('back_to_room', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    if (socket.id === room.hostId) {
      clearRoomTimers(room);
      room.phase = 'lobby';
      room.match = null;
      room.players.forEach(p => { p.role = 'pending'; });
      io.to(room.id).emit('returned_to_room');
      broadcastRoomState(room);
      broadcastRoomsList();
    } else {
      const player = room.players.find(p => p.id === socket.id);
      if (player) player.role = 'pending';
      socket.emit('returned_to_room');
      broadcastRoomState(room);
    }
  });

  socket.on('move_intent', ({ x, y } = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.phase !== 'playing' || !room.match) return;
    const ent = room.match.entities.find(e => e.id === socket.id && !e.isBot && e.alive);
    if (!ent) return;
    const tx = Number(x), ty = Number(y);
    if (!Number.isInteger(tx) || !Number.isInteger(ty)) return;
    const legal = getValidMoves(room.match, ent);
    if (legal.some(m => m.x === tx && m.y === ty)) {
      tryMoveEntity(room, room.match, ent, tx, ty, Date.now());
    }
  });

  socket.on('promote', (choice) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.match) return;
    const ent = room.match.entities.find(e => e.id === socket.id && !e.isBot && e.alive);
    if (!ent || ent.tier !== 1 || ent.xp < PROMOTE_XP) return;
    if (!['knight', 'bishop', 'rook'].includes(choice)) return;
    const overflow = Math.max(0, ent.xp - PROMOTE_XP);
    ent.type = choice;
    ent.tier = 2;
    ent.xp = PROMOTE_XP;
    ent.masteryXp = Math.min(getMasteryCap(choice), overflow * (1 - PROMOTE_OVERFLOW_LOSS));
    ent.pendingPromo = false;
  });

  socket.on('disconnect', () => removeFromCurrentRoom(socket, false));
});

server.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));