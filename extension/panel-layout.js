(() => {
  'use strict';

  // 同一后台的订单页和玩家信息页共用布局。两个浮窗各自使用一个 key。
  const pixels = value => typeof value === 'string' && /^\d+(?:\.\d+)?px$/.test(value) && Number.isFinite(parseFloat(value))
    ? parseFloat(value) : null;

  globalThis.WorkToolPanelLayout = function ({ key, host, panel, header, defaultTop, resizable = false }) {
    const initial = { right: host.style.right, bottom: host.style.bottom };
    let layout = {}, inMemory = false, drag = null;
    function read() {
      if (inMemory) return layout;
      try {
        const saved = JSON.parse(localStorage.getItem(key) || 'null');
        return saved && typeof saved === 'object' ? saved : {};
      } catch { return layout; }
    }
    function save(changes) {
      layout = { ...read(), ...changes };
      if (!inMemory) {
        try { localStorage.setItem(key, JSON.stringify(layout)); }
        catch { inMemory = true; }
      }
    }

    // 以左上角为锚点，内容变多时在窗内滚动。小屏幕只临时调整显示位置，不覆盖拖动记录。
    const viewportWidth = () => document.documentElement.clientWidth || innerWidth;
    function place(left, top, width) {
      const x = Math.max(0, Math.min(left, viewportWidth() - width));
      const y = Math.max(0, Math.min(top, innerHeight - 128));
      host.style.right = host.style.bottom = 'auto';
      host.style.left = x + 'px';
      host.style.top = y + 'px';
      panel.style.maxHeight = (innerHeight - y) + 'px';
      if (resizable) panel.style.maxWidth = (viewportWidth() - x) + 'px';
    }
    function position() {
      if (host.style.display === 'none' || drag) return;
      const left = pixels(layout.left), top = pixels(layout.top);
      const moved = layout.manual === true && left !== null && top !== null;
      if (!moved && !defaultTop) {
        host.style.left = host.style.top = '';
        host.style.right = initial.right;
        host.style.bottom = initial.bottom;
        panel.style.maxHeight = '';
        return;
      }
      // 重算自然宽度，避免上次窄窗口留下的 maxWidth 限制新位置。
      if (resizable) panel.style.maxWidth = viewportWidth() + 'px';
      place(left ?? 16, moved ? top : Math.max(top ?? 56, defaultTop()), panel.offsetWidth);
    }
    let width = '', height = '';
    function restore() {
      if (drag) return;
      layout = read();
      if (resizable) {
        width = panel.style.width = pixels(layout.width) > 0 ? layout.width : '';
        height = panel.style.height = pixels(layout.height) > 0 ? layout.height : '';
      }
      position();
    }
    if (resizable) {
      // 原生拖动右下角只改内联宽高。内容更新、收起以及窗口缩放不应把临时位置写回。
      new MutationObserver(() => {
        if (width === panel.style.width && height === panel.style.height) return;
        width = panel.style.width;
        height = panel.style.height;
        save({ width, height });
      }).observe(panel, { attributes: true, attributeFilter: ['style'] });
    }
    header.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0 || event.target.closest('button')) return;
      const rect = host.getBoundingClientRect();
      header.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect, moved: false };
      event.preventDefault();
    });
    header.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && !dx && !dy) return;
      drag.moved = true;
      // 初始右下角定位可能含小数；对齐像素，避免样式序列化后重开时产生偏移。
      place(Math.round(drag.rect.left + dx), Math.round(drag.rect.top + dy), drag.rect.width);
    });
    function endDrag(event) {
      if (!drag || event.pointerId !== drag.id) return;
      if (drag.moved) save({ manual: true, left: host.style.left, top: host.style.top });
      drag = null;
    }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) header.addEventListener(type, endDrag);
    window.addEventListener('resize', position);
    window.addEventListener('pageshow', restore);
    return restore;
  };
})();
