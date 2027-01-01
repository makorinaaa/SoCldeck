// Chromium の js-flags に、V8 のフラグを足す。すでに指定されている値は残す
// （appendSwitch は同じ名前の前の値を上書きするため）。
// 値にカンマを含むフラグ（ファイル名など）を壊さないように、指定された文字列は書き換えず、後ろに足すだけにする
function appendJsFlags(commandLine, flags) {
  const existing = commandLine.hasSwitch('js-flags') ? commandLine.getSwitchValue('js-flags') : '';
  const nameOf = flag => flag.replace(/^--?(?:no[-_]?)?/, '').split('=')[0].replace(/_/g, '-');
  // 利用者が指定した値（打ち消しを含む）を優先する。区切って調べるのは、同じフラグがあるかどうかだけ
  const names = new Set(existing.split(/[\s,]+/).filter(part => part.startsWith('-')).map(nameOf));
  const added = flags.filter(flag => !names.has(nameOf(flag)));
  if (!added.length) return existing;
  const value = [existing, ...added].filter(Boolean).join(' ');
  commandLine.appendSwitch('js-flags', value);
  return value;
}

module.exports = { appendJsFlags };
