(function (root) {
  'use strict';
  // 后台读取适配：只用页面自己的只读查询（订单列表、玩家信息、区服列表），参数与真实页面一致，
  // 详见 reports/crown-backend-check.md。所有请求串行，取消后不再发出后续请求。
  const calc = root.WorkToolCrown || (typeof require === 'function' ? require('./crown-calc.js') : null);
  const ORDER_PAGE = 1000, PLAYER_PAGE = 250, RETRIES = 3;
  function pageCount(value) {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  class LoginError extends Error {}
  class QueryError extends Error {}
  const text = value => String(value ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&').trim();
  // 平台ID 含 demo（如“100-demo”）的是测试平台数据，冠名统计和区服反查一律忽略。
  const DEMO_PLATFORM = /(?:^|[^a-z])demo(?:[^a-z]|$)/i;
  const isDemoPlatform = row => !!row && typeof row === 'object' &&
    ['pfid', 'pf_id', 'pfname', 'pf_name', 'platform', 'platform_id'].some(key => row[key] != null && DEMO_PLATFORM.test(text(row[key])));
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason || Error('已取消')); }, { once: true });
  });

  // 登录失效时后台通常重定向到登录页并返回 200 的 HTML，因此不能只看状态码。
  async function post(path, params, { signal, fetchImpl = root.fetch.bind(root) } = {}) {
    let lastError;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      if (signal?.aborted) throw signal.reason || Error('已取消');
      let response;
      try {
        response = await fetchImpl(path, { method: 'POST', body: new URLSearchParams(params), credentials: 'same-origin', signal,
          headers: { 'X-Requested-With': 'XMLHttpRequest' } });
      } catch (error) {
        if (signal?.aborted) throw signal.reason || error;
        lastError = Error('网络请求失败：' + error.message);
        await sleep(1000 * (attempt + 1), signal); continue;
      }
      if (response.status >= 500) { lastError = Error(`后台返回 ${response.status}`); await sleep(1000 * (attempt + 1), signal); continue; }
      const body = await response.text();
      let json;
      try { json = JSON.parse(body); } catch { json = null; }
      if (response.redirected || response.status === 401 || response.status === 403 || json === null) throw new LoginError('登录失效或后台返回异常，请刷新后台页面重新登录后再查');
      // 新订单接口可能把筛选错误与空 data 一同返回，不能把这种响应判成“没有订单”。
      if (json && (json.error || (json.errno != null && Number(json.errno) !== 0))) {
        throw new QueryError('后台查询失败：' + text(json.errmsg || json.error || json.message || json.errno));
      }
      if (response.status >= 400) throw Error(`后台查询失败：HTTP ${response.status}`);
      return json;
    }
    throw lastError;
  }

  async function servers(gid, options) {
    const json = await post('/order/getgidpsid', { gid }, options);
    const list = Array.isArray(json) ? json : Object.values(json || {});
    return list.map(s => ({ gid: String(s.gid ?? gid), psid: String(s.psid), name: text(s.psname) })).filter(s => s.psid);
  }

  function parsePlayer(row, gid) {
    // 玩家页取“累充金额”作候选预筛选及展示；最终达标仍只累计订单real_amount。
    return { gameId: String(gid), serverId: text(row._psid), roleId: text(row.roleid_pre), roleName: text(row.role_name),
      createdAt: text(row.create_time), totalCents: calc.toCents(text(row.pay_money)) };
  }
  // 同一秒创建的角色可能在翻页时换位。跨页重复时换分页边界、再换排序方向，
  // 每轮从头读取。旧轮次的角色只用于检查名单变化，绝不拼接不同轮次凑足总数。
  const playerScans = [[PLAYER_PAGE, 'asc'], [200, 'asc'], [PLAYER_PAGE, 'desc']];
  async function players({ gid, psid }, { signal, onPage, fetchImpl } = {}) {
    const observed = new Set();
    let total = null;
    for (const [retry, [size, sort]] of playerScans.entries()) {
      const list = [], seen = new Map();
      const incomplete = reason => ({ players: list, complete: false, reason });
      if (retry) onPage?.({ read: 0, total, retry });
      let overlap = '';
      for (let start = 0; total === null || start < total; start += size) {
        const page = start / size + 1;
        const json = await post('/game/playerinfo', { draw: '1', 'search[start]': String(start), 'search[length]': String(size),
          'order[create_time]': sort, gid, ps_id: psid, role_id: '', role_name: '', uid: '', puid: '', pfid: '0', pfid_channel: '', showdemo: '1' },
          { signal, fetchImpl });
        signal?.throwIfAborted();
        const count = pageCount(json.recordsFiltered);
        if (count === null || !Array.isArray(json.data)) return incomplete('玩家信息缺少分页字段');
        if (total !== null && count !== total) return incomplete('读取期间玩家数量发生变化，请重新查询');
        total = count;
        if (json.data.length !== Math.min(size, total - start)) return incomplete(`玩家信息第 ${page} 页条数不符`);
        for (const row of json.data) {
          const player = parsePlayer(row, gid), key = calc.roleKey(player);
          if (player.serverId !== String(psid) || !player.roleId) return incomplete(`玩家信息第 ${page} 页的区服或角色ID与查询不符`);
          const first = seen.get(key);
          if (first === page) return incomplete(`玩家信息第 ${page} 页内出现重复角色（ID ${player.roleId}），请核对后台玩家记录`);
          seen.set(key, page);
          if (first) {
            overlap ||= `第 ${first} 页与第 ${page} 页出现重复角色（ID ${player.roleId}）`;
            continue;
          }
          observed.add(key);
          if (!isDemoPlatform(row)) list.push(player);
        }
        if (overlap) break;
        onPage?.({ read: list.length, total, retry });
      }
      if (!overlap) {
        if (observed.size !== total) return incomplete('读取期间玩家名单发生变化，请重新查询');
        return { players: list, complete: true };
      }
      if (retry === playerScans.length - 1) return incomplete(`自动重读 ${retry} 次后，${overlap}，分页可能遗漏，请稍后重试`);
    }
  }

  // 结果表只有区服名称时，用结果行里的角色信息反查玩家信息接口，取得角色真实的区服ID（_psid）。
  // 角色ID可能跨服重复：先同时带角色ID、角色名和黑桃uid限定；查不到时逐级放宽筛选，不改变玩家名单读取逻辑。
  const LOOKUP_LIMIT = 1000;
  async function locateServers({ gid, psid, psids, roleId = '', roleName = '', uid = '' }, { signal, fetchImpl } = {}) {
    const wanted = { roleId: String(roleId ?? '').trim(), roleName: String(roleName ?? '').trim(), uid: String(uid ?? '').trim() };
    if (!wanted.roleId && !wanted.roleName) return { complete: false, servers: [], reason: '结果行缺少角色ID和角色名' };
    const filters = [{ role_id: wanted.roleId, role_name: wanted.roleName, uid: wanted.uid }];
    if (wanted.roleName) filters.push({ role_id: wanted.roleId, role_name: '', uid: wanted.uid });
    if (wanted.roleName || wanted.uid) filters.push({ role_id: wanted.roleId, role_name: '', uid: '' });
    const seen = new Set(), attempts = [];
    for (const filter of filters) {
      const key = JSON.stringify(filter);
      if (seen.has(key)) continue;
      seen.add(key); attempts.push(filter);
    }
    // 不同页面和接口版本对“全部区服”的取值不同（空值、0、-1 或省略）；按页面给出的值优先逐个尝试。
    const serverPsids = [];
    for (const value of Array.isArray(psids) && psids.length ? psids : [psid]) {
      const normalized = value == null ? null : String(value);
      if (!serverPsids.some(v => v === normalized)) serverPsids.push(normalized);
    }
    let lastReason = '后台没有返回该角色的玩家信息';
    for (const filter of attempts) {
      for (const serverPsid of serverPsids) {
        const found = new Set();
        let total = null, failed = null;
        for (let start = 0; total === null || start < total; start += PLAYER_PAGE) {
          let json;
          const params = { draw: '1', 'search[start]': String(start), 'search[length]': String(PLAYER_PAGE),
            'order[create_time]': 'asc', gid: String(gid), role_id: filter.role_id, role_name: filter.role_name,
            uid: filter.uid, puid: '', pfid: '0', pfid_channel: '', showdemo: '1' };
          if (serverPsid !== null) params.ps_id = serverPsid;
          try {
            json = await post('/game/playerinfo', params, { signal, fetchImpl });
          } catch (error) {
            if (signal?.aborted || !(error instanceof QueryError)) throw error;
            failed = error.message || String(error); break;
          }
          signal?.throwIfAborted();
          const count = pageCount(json.recordsFiltered);
          if (count === null || !Array.isArray(json.data)) { failed = '玩家信息缺少分页字段'; break; }
          if (total !== null && count !== total) { failed = '反查区服时玩家数量发生变化，请重试'; break; }
          total = count;
          if (count > LOOKUP_LIMIT) { failed = `按角色反查返回 ${count} 条记录，无法自动确认区服`; break; }
          if (json.data.length !== Math.min(PLAYER_PAGE, total - start)) { failed = '玩家信息分页条数不符'; break; }
          for (const row of json.data) {
            if (isDemoPlatform(row)) continue;
            const role = parsePlayer(row, gid);
            if (!role.serverId || !role.roleId) continue;
            if (filter.role_id && role.roleId !== filter.role_id) continue;
            if (!filter.role_id && filter.role_name && role.roleName !== filter.role_name) continue;
            found.add(role.serverId);
          }
        }
        if (failed) { lastReason = failed; continue; }
        if (found.size) return { complete: true, servers: [...found] };
        lastReason = '后台没有返回该角色的玩家信息';
      }
    }
    return { complete: false, servers: [], reason: lastReason };
  }

  // 订单行：只统计 pay_status=1（已支付）的真实扣款金额；row.psid 是区服名称，区服ID取查询条件。
  function parseOrder(row, { gid, psid }) {
    const pay = String(row.pay_status ?? '');
    if (pay !== '0' && pay !== '1') return { error: '订单缺少可识别的支付状态' };
    if (pay === '0') return { unpaid: true };
    const order = { orderId: text(row.orderno), gameId: text(row.gid_ ?? gid), serverId: String(psid), roleId: text(row.role_id),
      roleName: text(row.role_name), createdAt: calc.normTime(text(row.add_time)), amountCents: calc.toCents(text(row.real_amount)) };
    if (!order.orderId || !order.createdAt || order.amountCents === null) return { error: `已支付订单 ${order.orderId || '(无订单号)'} 缺少订单号、创建时间或真实扣款金额` };
    return { order };
  }
  // 订单按创建时间倒序返回；读取期间若有新订单插入导致总数变化，整段重读（最多 3 次）。
  async function readOrders(role, startDate, endDate, { signal, fetchImpl, queryServerId = role.serverId, serverName = null, expectedServerName } = {}) {
    for (let round = 0; round < 3; round++) {
      const list = [];
      let total = null, changed = false, otherServerCount = 0, demoOrderCount = 0;
      for (let start = 0; total === null || start < total; start += ORDER_PAGE) {
        // 与当前 order-filter.js 的 OrderFilter.normalize 输出及 jQuery 数组序列化一致。
        const json = await post('/order/ls', { draw: '1', start: String(start), length: String(ORDER_PAGE), 'game_ids[]': role.gameId, pfid: '0',
          psid: String(queryServerId), status: '-1', role_name: '', role_id: role.roleId, orderno: '', pf_orderno: '', product_id: '', product_name: '',
          date: `${startDate} ~ ${endDate}`, stat_search_timetype: 'add_time' }, { signal, fetchImpl });
        const count = pageCount(json.recordsFiltered);
        if (count === null || !Array.isArray(json.data)) return { orders: [], complete: false, reason: '订单列表缺少分页字段' };
        if (total !== null && count !== total) { changed = true; break; }
        total = count;
        if (json.data.length !== Math.min(ORDER_PAGE, total - start)) return { orders: [], complete: false, reason: `订单第 ${start / ORDER_PAGE + 1} 页条数不足` };
        for (const row of json.data) {
          if (isDemoPlatform(row)) { demoOrderCount++; continue; }
          if (serverName !== null) {
            if (text(row.gid_ ?? role.gameId) !== role.gameId || text(row.role_id) !== role.roleId) {
              return { orders: [], complete: false, reason: '按角色查询返回了其他游戏或角色的订单，无法核对区服' };
            }
            const name = text(row.psid);
            if (!name) return { orders: [], complete: false, reason: '订单缺少区服名称，无法核对目标区服' };
            if (name !== serverName) { otherServerCount++; continue; }
          }
          const parsed = parseOrder(row, { gid: role.gameId, psid: role.serverId });
          if (parsed.error) return { orders: [], complete: false, reason: parsed.error };
          // 按区服 ID 查询时也核对后台明确返回的服名，防止将其他区服的实付计入本服。
          if (parsed.order && serverName === null && expectedServerName) {
            const name = text(row.psid);
            if (name && name !== expectedServerName) return { orders: [], complete: false, reason: '已支付订单的区服名称与目标区服不符' };
          }
          if (parsed.order) list.push(parsed.order);
        }
      }
      if (changed) continue;
      // 同一订单号内容不一致时不能任取一条，否则可能按错误金额判定达标。
      const { orders, conflicts } = calc.dedupe(list);
      if (conflicts.length) return { orders: [], complete: false, reason: `订单号重复但内容不一致：${conflicts.join('、')}` };
      return { orders, orderCount: total - demoOrderCount, otherServerCount, demoOrderCount, complete: true };
    }
    return { orders: [], complete: false, reason: '读取期间订单数量持续变化，请稍后重试' };
  }

  // ID始终作为文本传递，绝不转为32位整数或截断。部分后台的订单筛选仍拒绝大区服ID，
  // 只在明确报psid无效时改用“单游戏＋角色”查询，并用唯一的区服名称逐行核对。
  async function orders(role, startDate, endDate, options = {}) {
    const target = { ...role, gameId: String(role.gameId).trim(), serverId: String(role.serverId).trim(), roleId: String(role.roleId).trim() };
    // 一轮查询中，同游戏同区服只验证一次兼容路径。每笔订单仍须核对游戏、角色和唯一服名。
    const key = JSON.stringify([target.gameId, target.serverId]);
    let serverName = options.fallbackServers?.get(key);
    if (!serverName) {
      try { return await readOrders(target, startDate, endDate, options); }
      catch (error) {
        if (!(error instanceof QueryError) || !/\bpsid\b.*(?:无效|invalid)/i.test(error.message)) throw error;
      }
      const list = await servers(target.gameId, options);
      const matches = list.filter(s => s.psid === target.serverId);
      if (matches.length !== 1 || !matches[0].name || matches[0].gid !== target.gameId ||
          list.filter(s => s.name === matches[0].name).length !== 1) {
        throw Error('后台不接受此区服ID，且区服名称无法唯一对应，查询不完整');
      }
      serverName = matches[0].name;
    }
    if (options.expectedServerName && serverName !== options.expectedServerName) throw Error('目标区服名称已变化，请重新打开查冠名权窗口');
    options.fallbackServers?.set(key, serverName);
    const result = await readOrders(target, startDate, endDate, { ...options, queryServerId: '-1', serverName });
    return { ...result, scopeNote: `后台拒绝区服ID筛选，已按“${serverName}”严格核对，排除其他区服 ${result.otherServerCount || 0} 笔订单` };
  }

  // 北京时间今天，不依赖电脑时区。
  const beijingToday = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 10);

  const api = { LoginError, QueryError, text, post, servers, players, parsePlayer, locateServers, isDemoPlatform, orders, parseOrder, beijingToday, ORDER_PAGE, PLAYER_PAGE };
  root.WorkToolCrownFetch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
