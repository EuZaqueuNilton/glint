const invalid = (message) => { throw Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' }); };
export function validateInvocation(name, args) {
  if (['browser_wait', 'browser_assert'].includes(name)) {
    const kind = args.condition || 'text';
    if (['text', 'url'].includes(kind)) {
      const expected = args.text ?? args.expected;
      if (typeof expected !== 'string' || !expected.length) invalid(`${kind} requires non-empty text or expected.`);
    }
    if (kind === 'javascript' && !args.expression?.trim()) invalid('javascript requires an expression.');
    if (['visible', 'hidden', 'value', 'checked'].includes(kind) && !args.uid && !args.selector) invalid(`${kind} requires uid or selector.`);
    if (kind === 'value' && typeof args.expected !== 'string') invalid('value requires a string expected value.');
    if (kind === 'checked' && typeof args.expected !== 'boolean') invalid('checked requires a boolean expected value.');
    if (kind === 'count' && (!args.selector || !Number.isInteger(args.expected) || args.expected < 0)) invalid('count requires selector and non-negative integer expected.');
  }
  if (name === 'browser_act') {
    if (['fill', 'type_text'].includes(args.action) && typeof args.text !== 'string') invalid(`${args.action} requires text (empty string is allowed).`);
    if (args.action === 'navigate' && !args.url) invalid('navigate requires url.');
    if (args.action === 'press_key' && !args.key) invalid('press_key requires key.');
    if (args.action === 'select' && !args.values?.length && typeof args.text !== 'string') invalid('select requires values or text.');
    if (args.action === 'upload' && !args.files?.length) invalid('upload requires files.');
    if (['clear', 'focus', 'scroll_into_view'].includes(args.action) && !args.uid && !args.selector) invalid(`${args.action} requires uid or selector.`);
  }
  if (name === 'browser_tab') {
    if (!['close_group', 'close_mine'].includes(args.action) && !Number.isInteger(args.tab_id)) {
      invalid(`${args.action} requires tab_id.`);
    }
  }
  if (name === 'browser_storage') {
    if (args.action === 'set' && !args.key) invalid('storage set requires key.');
    if (args.action === 'remove' && !args.key) invalid('storage remove requires key.');
  }
}
