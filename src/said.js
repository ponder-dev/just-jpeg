// Sentences that travel with an error to the window (languages).
//
// The conversion worker has no window and no language: it cannot say a
// failure in the person's words. So an error made here carries its English
// sentence and its slots (err.said), the worker posts them, and the page looks
// the sentence up in the window's language (app.js, sayFailure). The message
// stays the English, filled in exactly as before, which is all the command
// line ever prints: it stays English on purpose (CONTRACT.md section 12).
//
// t() only marks a sentence for the window's list of sentences (bin/strings
// reads every t('...') in src/) and gives the English back unchanged.
//
// A message that is not ours (a decoder library's, the system's) has no
// sentence and reaches the window as it is.

export const t = (sentence) => sentence;

/** A {slot} sentence filled in, as a template string would be. */
export const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));

/**
 * An error whose message is the English filled in and which carries the
 * sentence for the window. A slot may itself hold another error's said
 * ({ text, vars }) or a plain message.
 */
export function failure(text, vars = {}, ErrorClass = Error) {
  const err = new ErrorClass(english({ text, vars }));
  err.said = { text, vars };
  return err;
}

/** A said in English: its sentence filled in, any said in a slot filled in too. */
export function english(said) {
  if (!said || typeof said !== 'object') return String(said == null ? '' : said);
  if (typeof said.text !== 'string') return String(said.message || '');
  const vars = Object.fromEntries(Object.entries(said.vars || {}).map(([k, v]) => [k, v && typeof v === 'object' ? english(v) : v]));
  return fill(said.text, vars);
}

/** What an error says, for the window: its sentence and slots, or its plain message when it has none. */
export function saidOf(err) {
  if (err && err.said && typeof err.said.text === 'string') return err.said;
  return { message: String((err && err.message) || err || '') };
}
