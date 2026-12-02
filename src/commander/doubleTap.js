// 連按兩下修飾鍵（⌘ 或 ⌥）的判斷。純邏輯，事件由呼叫端餵進來，方便測試。
//
// 算數的「一下」：單獨按下再放開、按住不超過 maxHoldMs，中間沒有碰別的鍵或滑鼠。
// 這樣 ⌘C、⌘V 或按著 ⌘ 點東西都不會誤觸。左右兩邊的同一種修飾鍵算同一個。

// uiohook 的 keycode（左、右）
const MODIFIER_KEYCODES = {
  Option: [56, 3640],
  Command: [3675, 3676]
};

function normalizeModifier(name) {
  const s = String(name || '').toLowerCase();
  if (['option', 'alt', '⌥'].includes(s)) return 'Option';
  if (['command', 'cmd', 'meta', '⌘'].includes(s)) return 'Command';
  return '';
}

class DoubleTapDetector {
  constructor({ modifier, onTrigger, maxHoldMs = 350, maxGapMs = 400 }) {
    this.codes = new Set(MODIFIER_KEYCODES[normalizeModifier(modifier)] || []);
    this.onTrigger = onTrigger;
    this.maxHoldMs = maxHoldMs;
    this.maxGapMs = maxGapMs;
    this.reset();
  }

  reset() {
    this.downAt = null;
    this.dirty = false;
    this.lastTapAt = null;
  }

  keydown(code, t) {
    if (!this.codes.has(code)) return this.interrupt();
    if (this.downAt !== null) return; // 按住時的重複事件
    this.downAt = t;
    this.dirty = false;
  }

  keyup(code, t) {
    if (!this.codes.has(code) || this.downAt === null) return;
    const held = t - this.downAt;
    this.downAt = null;
    if (this.dirty || held > this.maxHoldMs) {
      this.dirty = false;
      this.lastTapAt = null;
      return;
    }
    if (this.lastTapAt !== null && t - this.lastTapAt <= this.maxGapMs) {
      this.lastTapAt = null;
      this.onTrigger();
      return;
    }
    this.lastTapAt = t;
  }

  // 別的鍵或滑鼠按下：這一輪不算
  interrupt() {
    if (this.downAt !== null) this.dirty = true;
    this.lastTapAt = null;
  }
}

module.exports = { DoubleTapDetector, normalizeModifier, MODIFIER_KEYCODES };
