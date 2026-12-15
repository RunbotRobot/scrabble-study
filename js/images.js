import { WORKER_URL } from './sync.js';
import { openImageEditor } from './image-editor.js';

/** Whether pictures are shown at all. Off every time the app is opened,
 * on purpose: some sessions are quizzed with pictures and some without,
 * and "without" is the one that should need no setup. It is held in
 * memory only, never saved, so a fresh open can't inherit it.
 *
 * One exception, for the app reloading itself. A tab left open across a
 * deploy reloads when it notices a newer version (see app.js), and that
 * would otherwise switch pictures off in the middle of a session that
 * had just switched them on. So just before such a reload the setting is
 * left in sessionStorage for the next load to pick up, and picking it up
 * *removes* it: it survives exactly that one reload and nothing further,
 * so an ordinary open still starts with pictures off. */
const HANDOFF_KEY = 'scrabbleStudy.imagesAcrossReload';

function takeHandoff() {
  try {
    const carried = sessionStorage.getItem(HANDOFF_KEY) === '1';
    sessionStorage.removeItem(HANDOFF_KEY);
    return carried;
  } catch {
    return false;   // storage can be unavailable; the safe answer is "off"
  }
}

let enabled = takeHandoff();
const enabledListeners = new Set();

export function imagesEnabled() {
  return enabled;
}

export function setImagesEnabled(on) {
  const next = Boolean(on);
  if (next === enabled) return;
  enabled = next;
  for (const fn of enabledListeners) fn(enabled);
}

/** Calls `fn(enabled)` whenever the setting changes, so what is already
 * on screen can be redrawn rather than waiting for the next card. */
export function onImagesEnabledChange(fn) {
  enabledListeners.add(fn);
}

/** Call immediately before the app reloads itself. */
export function keepImagesAcrossReload() {
  if (!enabled) return;
  try {
    sessionStorage.setItem(HANDOFF_KEY, '1');
  } catch {
    // Nothing to be done; pictures simply start off after the reload.
  }
}

/** One-time cache-buster, and hopefully the last one. The image
 * endpoint used to answer with `max-age=31536000, immutable`, which was
 * simply untrue of a URL that PUT replaces and DELETE evicts: browsers
 * that had displayed a picture were entitled to keep serving those
 * bytes for a year without ever asking again, so the whole original set
 * of generated images stayed visible on exactly the devices that had
 * seen them even after being deleted server-side. The worker now sends
 * `no-cache` (see IMAGE_CACHE_HEADERS there), but that only governs
 * responses it still gets asked for — an entry already stored as
 * immutable is unreachable by any header, and a *different URL* is the
 * only thing that dislodges it. Bumping this number gives every word a
 * cache key no browser has an old entry under. Nothing should need to
 * bump it again now that the endpoint revalidates. */
const IMAGE_CACHE_BUST = 2;

/** URL for a root word's cached illustration — 404s until one's been
 * uploaded (see mountImageSlots). Images are global/shared, not per
 * sync ID — the same word always gets the same picture for everyone,
 * from whoever generated and uploaded it first. */
export function imageUrlFor(word) {
  return `${WORKER_URL}/image/${encodeURIComponent(word)}?v=${IMAGE_CACHE_BUST}`;
}

/** Pictures fetched before anything asks to display them, keyed by
 * word. Holding the Image objects matters as much as firing the
 * requests: a browser keeps a decoded copy alive while one is
 * referenced, so revealing an answer paints from memory instead of
 * re-reading and re-decoding the file — and since the endpoint answers
 * `no-cache` (see the worker), an unreferenced picture would still owe
 * a revalidation round-trip at the moment it's needed, which is the
 * moment this exists to protect. Bounded, because a long session
 * touches every root in the deck and a decoded bitmap is far larger
 * than the file it came from. */
const PRELOAD_LIMIT = 24;
const preloaded = new Map();

/** Starts loading these roots' pictures now, so that a card whose
 * illustration only appears on "Show answer" (see app.js) has it ready
 * the instant it's revealed rather than beginning the download then.
 * Words with no picture uploaded yet simply 404 and cost nothing. */
export function preloadImages(words) {
  if (!enabled) return;
  for (const word of words) {
    if (preloaded.has(word)) continue;
    const img = new Image();
    img.src = imageUrlFor(word);
    preloaded.set(word, img);
    // Map iterates in insertion order, so the first key is the oldest.
    if (preloaded.size > PRELOAD_LIMIT) preloaded.delete(preloaded.keys().next().value);
  }
}

/** Text to copy into Gemini (or any other image generator) — this app
 * never calls an image-generation API itself (see README's "Root word
 * images": every free option tried either had no usable free tier or,
 * worse, produced unsafe content unprompted), so generating is a
 * manual step: copy this prompt, generate elsewhere, paste/upload the
 * result back in. */
export function geminiPromptFor(word, definition) {
  const gloss = definition || 'no definition on file';
  // "Photograph of" rather than "photorealistic image of": naming the
  // medium steers a generator harder than describing the style does.
  // The no-lettering clause enumerates the forms it actually turns up
  // in — a title across the top, a caption, a label on a part of the
  // subject — because a bare "no text" has not been enough (see the
  // Edit tools in js/image-editor.js, which exist for when it isn't).
  // The definition stays behind a colon rather than becoming the object
  // of "a photograph of". Plenty of them are verb glosses — "to stot
  // (to bound with a stiff-legged gait)" — and "a photograph of to
  // stot" is not a sentence a generator should have to interpret.
  return `A photograph illustrating the Scrabble word "${word}": ${gloss}. Photorealistic, natural lighting, sharp focus, plain uncluttered background. The word itself must not appear anywhere in the picture: no text, lettering, titles, captions, labels or watermarks.`;
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Placeholder markup for a root's illustration slot — inert until
 * mountImageSlots (below) finds it in the DOM and wires it up. Callers
 * that build HTML via innerHTML should include this, then call
 * mountImageSlots() on the container right after setting it. */
export function imageSlotHtml(word, definition) {
  // With pictures off there is no slot at all — not a hidden one — so
  // nothing is fetched, probed or offered for upload, and every caller
  // gets this for free.
  if (!enabled) return '';
  return `
    <div class="wd-image-wrap" data-image-word="${escapeAttr(word)}" data-image-definition="${escapeAttr(definition || '')}">
      <div class="wd-image-checking"></div>
    </div>
  `;
}

/** Whether the one-tap "Paste image" button is worth showing. The
 * async clipboard API is the only way to *pull* an image off the
 * clipboard on a phone; without it the only paste route is the
 * browser's own long-press menu over an editable element (see
 * PASTE_ZONE_HINT). Secure-context only, which the deployed site is. */
const CAN_READ_CLIPBOARD = typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function';

const PASTE_ZONE_HINT = CAN_READ_CLIPBOARD
  ? 'or long-press here and pick Paste'
  : 'Tap here, then paste an image';

function missingStateHtml() {
  return `
    <div class="wd-image-add">
      <button type="button" class="wd-image-copy-btn secondary">Copy Gemini prompt</button>
      ${CAN_READ_CLIPBOARD ? '<button type="button" class="wd-image-paste-btn secondary">Paste image</button>' : ''}
      <div
        class="wd-image-paste-zone"
        contenteditable="true"
        role="textbox"
        spellcheck="false"
        aria-label="Paste an image here"
        data-placeholder="${escapeAttr(PASTE_ZONE_HINT)}"
      ></div>
      <button type="button" class="wd-image-choose-btn secondary">Choose a file</button>
      <input type="file" accept="image/*" class="wd-image-file-input" hidden />
      <form class="wd-image-url-form" novalidate>
        <input
          type="url"
          class="wd-image-url-input"
          placeholder="or paste a web page or image address"
          aria-label="Image address"
          inputmode="url"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        <button type="submit" class="wd-image-url-btn secondary">Find pictures</button>
      </form>
      <p class="wd-image-upload-status"></p>
    </div>
  `;
}

/** Pulls whatever image is on the clipboard and uploads it — the phone
 * path, where there's no Ctrl+V and the long-press menu is the only
 * alternative. Must call navigator.clipboard.read() *before* awaiting
 * anything else: Safari only honours it while the tap that triggered it
 * still counts as user activation, and an intervening await spends
 * that. */
async function pasteFromClipboard(wrapEl) {
  const statusEl = wrapEl.querySelector('.wd-image-upload-status');
  const word = wrapEl.dataset.imageWord;
  let items;
  try {
    items = await navigator.clipboard.read();
  } catch (err) {
    // NotAllowedError covers both a denied permission prompt and a
    // gesture the browser decided had expired; neither is worth a
    // stack trace at someone trying to add a picture.
    statusEl.textContent =
      err.name === 'NotAllowedError'
        ? "⚠️ The browser wouldn't share the clipboard. Long-press the box below and pick Paste, or choose a file."
        : `⚠️ Couldn't read the clipboard: ${err.message}`;
    return;
  }
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith('image/'));
    if (!type) continue;
    await uploadImage(word, await item.getType(type), wrapEl);
    return;
  }
  statusEl.textContent = 'No image on the clipboard — copy one in Gemini first.';
}

/** Recovers an image that a paste dropped into the editable box as
 * markup rather than handing over on the event. Safari in particular
 * will happily insert an <img src="blob:..."> and leave
 * clipboardData.items empty, so the picture is *there*, just not where
 * the paste handler looked for it. */
async function imageFromPasteZone(zoneEl) {
  const img = zoneEl.querySelector('img');
  if (!img?.src) return null;
  try {
    const res = await fetch(img.src);
    const blob = await res.blob();
    return blob.type.startsWith('image/') ? blob : null;
  } catch {
    return null;
  }
}

async function uploadImage(word, file, wrapEl, sourceUrl = null) {
  const statusEl = wrapEl.querySelector('.wd-image-upload-status');
  if (statusEl) statusEl.textContent = 'Uploading…';
  try {
    const res = await fetch(imageUrlFor(word), {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'image/png', ...(sourceUrl ? { 'X-Source-Url': sourceUrl } : {}) },
      body: file,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `upload failed (HTTP ${res.status})`);
    }
    // This word's preload entry, if any, is now a stale "nothing here"
    // — drop it so preloading picks the new picture up rather than
    // skipping the word as already known.
    preloaded.delete(word);
    showImage(wrapEl, URL.createObjectURL(file));
    return true;
  } catch (err) {
    console.error('Image upload failed:', err);
    if (statusEl) statusEl.textContent = `⚠️ ${err.message}`;
    return false;
  }
}

/** Adding a picture from a web address.
 *
 * The address can be a picture, or — far more often, since it is what is
 * sitting in the address bar — a page with pictures on it. The worker
 * lists what is at the address (`/image-candidates`); a link straight to
 * a picture is simply saved, and for a page they are put in front of you
 * one at a time to say "Yes, that's it" or "No, next". Each is downloaded
 * through the worker (`/image-proxy`) before it is shown, so what you
 * approve is the very file that is then stored, and one the worker can't
 * get hold of (a host that refuses it) never reaches the screen — it is
 * skipped without a word. The server has to do the downloading because a
 * browser can't read most other sites' pictures (no CORS).
 *
 * What is saved is a copy, uploaded to this app's own storage, so it
 * survives the original going away. */
const MIN_PICK_SIDE = 100;

async function candidatePicture(candidateUrl, pageUrl, { minSide = MIN_PICK_SIDE } = {}) {
  try {
    const res = await fetch(
      `${WORKER_URL}/image-proxy?url=${encodeURIComponent(candidateUrl)}&ref=${encodeURIComponent(pageUrl)}`
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const size = await new Promise((resolve) => {
      const probe = new Image();
      probe.onload = () => resolve({ w: probe.naturalWidth, h: probe.naturalHeight });
      probe.onerror = () => resolve(null);
      probe.src = objectUrl;
    });
    // Undecodable, or too small to be anything but a button or a bullet.
    if (!size || size.w < minSide || size.h < minSide) {
      URL.revokeObjectURL(objectUrl);
      return null;
    }
    return { blob, objectUrl, candidateUrl, ...size };
  } catch {
    return null;
  }
}

/** Shows `picture` with Yes/No buttons; resolves 'yes', 'no' or 'cancel'. */
function askAboutPicture(wrapEl, picture, position) {
  return new Promise((resolve) => {
    wrapEl.classList.remove('wd-image-loaded');
    wrapEl.classList.add('wd-image-missing');
    wrapEl.innerHTML = `
      <div class="wd-image-pick">
        <p class="wd-image-pick-question">Is this the one? <span class="wd-image-pick-count">${escapeAttr(position)}</span></p>
        <img class="wd-image-pick-img" alt="" src="${picture.objectUrl}" />
        <div class="wd-image-pick-buttons">
          <button type="button" class="wd-image-pick-yes">Yes</button>
          <button type="button" class="wd-image-pick-no secondary">No, next</button>
        </div>
        <button type="button" class="wd-image-pick-cancel secondary">Stop looking</button>
        <p class="wd-image-upload-status"></p>
      </div>
    `;
    wrapEl.querySelector('.wd-image-pick-yes').addEventListener('click', () => resolve('yes'));
    wrapEl.querySelector('.wd-image-pick-no').addEventListener('click', () => resolve('no'));
    wrapEl.querySelector('.wd-image-pick-cancel').addEventListener('click', () => resolve('cancel'));
    wrapEl.querySelector('.wd-image-pick-img').addEventListener('click', () => openLightbox(picture.objectUrl));
  });
}

async function addFromWebAddress(word, rawUrl, wrapEl) {
  // Looked up each time: the slot is redrawn between one step and the next.
  const say = (text) => {
    const statusEl = wrapEl.querySelector('.wd-image-upload-status');
    if (statusEl) statusEl.textContent = text;
  };
  let link;
  try {
    link = new URL(rawUrl.trim());
    if (link.protocol !== 'http:' && link.protocol !== 'https:') throw new Error('not web');
  } catch {
    say('⚠️ Paste a full web address, starting with http:// or https://');
    return;
  }
  say('Looking for pictures…');

  let found;
  try {
    const res = await fetch(`${WORKER_URL}/image-candidates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: link.href }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `couldn't read that address (HTTP ${res.status})`);
    found = body;
  } catch (err) {
    console.error('Looking up pictures at an address failed:', err);
    say(`⚠️ ${err.message}`);
    return;
  }

  // A link to the picture itself needs no second opinion.
  if (found.direct) {
    say('Saving a copy…');
    // Whatever size it is: you pointed straight at it.
    const picture = await candidatePicture(found.candidates[0], found.page, { minSide: 1 });
    if (!picture) {
      say("⚠️ Couldn't download that picture. Is the link still alive, and public?");
      return;
    }
    await uploadImage(word, picture.blob, wrapEl, link.href);
    URL.revokeObjectURL(picture.objectUrl);
    return;
  }

  const candidates = found.candidates;
  // One ahead, so that "No" is answered by a picture that is already
  // here rather than a wait.
  const fetched = new Map();
  const get = (i) => {
    if (i >= candidates.length) return null;
    if (!fetched.has(i)) fetched.set(i, candidatePicture(candidates[i], found.page));
    return fetched.get(i);
  };

  let shown = 0;
  let finished = false;
  for (let i = 0; i < candidates.length && !finished; i++) {
    if (!wrapEl.isConnected) return; // moved on to another card
    // Whatever was on screen has been answered; don't leave its buttons
    // looking live while the next picture is fetched.
    for (const button of wrapEl.querySelectorAll('button')) button.disabled = true;
    say(`Checking picture ${i + 1} of ${candidates.length}…`);
    get(i + 1);
    const picture = await get(i);
    if (!picture) continue;
    shown++;
    const answer = await askAboutPicture(wrapEl, picture, `(picture ${shown} · ${picture.w} × ${picture.h})`);
    if (answer === 'yes') {
      for (const button of wrapEl.querySelectorAll('button')) button.disabled = true;
      say('Saving a copy…');
      if (!(await uploadImage(word, picture.blob, wrapEl, found.page))) {
        showMissing(wrapEl, wrapEl.querySelector('.wd-image-upload-status')?.textContent || '⚠️ Saving failed.');
      }
      finished = true;
    } else if (answer === 'cancel') {
      showMissing(wrapEl);
      finished = true;
    }
  }
  for (const pending of fetched.values()) pending.then((p) => p && URL.revokeObjectURL(p.objectUrl));
  // Ran out of pictures without one being chosen.
  if (!finished && wrapEl.isConnected) {
    showMissing(
      wrapEl,
      shown > 0
        ? "That was the last picture on the page. Try another address, or paste one in."
        : "Couldn't get any usable pictures from that page. Try the picture's own address, or paste one in."
    );
  }
}

/** Text that is, on its own, a web link — what a paste of an image's
 * address looks like. */
function asWebLink(text) {
  const t = (text || '').trim();
  return /^https?:\/\/\S+$/i.test(t) ? t : null;
}

function wireMissing(wrapEl) {
  const word = wrapEl.dataset.imageWord;
  const definition = wrapEl.dataset.imageDefinition;

  const copyBtn = wrapEl.querySelector('.wd-image-copy-btn');
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(geminiPromptFor(word, definition));
      copyBtn.textContent = 'Copied!';
    } catch {
      copyBtn.textContent = "Couldn't copy";
    }
    setTimeout(() => {
      copyBtn.textContent = 'Copy Gemini prompt';
    }, 1500);
  });

  const pasteBtn = wrapEl.querySelector('.wd-image-paste-btn');
  if (pasteBtn) pasteBtn.addEventListener('click', () => pasteFromClipboard(wrapEl));

  const fileInput = wrapEl.querySelector('.wd-image-file-input');
  wrapEl.querySelector('.wd-image-choose-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) uploadImage(word, file, wrapEl);
  });

  const urlForm = wrapEl.querySelector('.wd-image-url-form');
  const urlInput = wrapEl.querySelector('.wd-image-url-input');
  urlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = urlForm.querySelector('button');
    submitBtn.disabled = true;
    await addFromWebAddress(word, urlInput.value, wrapEl);
    // On success the slot has been replaced; on failure it's still here
    // and should be usable again, with the address left to correct.
    submitBtn.disabled = false;
  });

  const zone = wrapEl.querySelector('.wd-image-paste-zone');
  zone.addEventListener('paste', (e) => {
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (item) {
      e.preventDefault();
      uploadImage(word, item.getAsFile(), wrapEl);
      return;
    }
    // Copying "image address" in a browser puts a link on the clipboard,
    // not a picture; pasting it here does the same as the address box.
    const link = asWebLink(e.clipboardData?.getData('text/plain'));
    if (link) {
      e.preventDefault();
      addFromWebAddress(word, link, wrapEl);
      return;
    }
    // Nothing usable on the event itself — but the box is editable, so
    // the paste may still land in it as markup a tick from now (see
    // imageFromPasteZone). Let it, look again, then empty the box
    // either way so a stray screenful of pasted text can't sit there
    // looking like it did something.
    setTimeout(async () => {
      const blob = await imageFromPasteZone(zone);
      zone.replaceChildren();
      if (blob) uploadImage(word, blob, wrapEl);
    }, 0);
  });
  // Enter in a contenteditable inserts a newline, which does nothing
  // here but push the hint text around.
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });
}

function showMissing(wrapEl, message = '') {
  wrapEl.classList.remove('wd-image-loaded');
  wrapEl.classList.add('wd-image-missing');
  wrapEl.innerHTML = missingStateHtml();
  wireMissing(wrapEl);
  if (message) wrapEl.querySelector('.wd-image-upload-status').textContent = message;
}

/** Full-screen viewer for one picture. A slot is 110-160px wide, which
 * suits the plain illustration the prompt asks for but not what an
 * image model often returns for an abstract definition — a labelled
 * diagram, where the labels are the whole value and are illegible that
 * small. One overlay is built once and reused, since only one picture
 * can be open at a time. */
let lightboxEl = null;

function closeLightbox() {
  if (lightboxEl) lightboxEl.hidden = true;
}

function openLightbox(src) {
  if (!lightboxEl) {
    lightboxEl = document.createElement('div');
    lightboxEl.className = 'wd-lightbox';
    lightboxEl.hidden = true;
    lightboxEl.innerHTML = `
      <img alt="" />
      <button type="button" class="wd-lightbox-close secondary" aria-label="Close">×</button>
    `;
    // Tapping the backdrop (or the close button) leaves; tapping the
    // picture switches between fit-to-screen and its real size, which
    // is the only way to actually read a diagram's labels on a phone.
    lightboxEl.addEventListener('click', closeLightbox);
    lightboxEl.querySelector('img').addEventListener('click', (e) => {
      e.stopPropagation();
      lightboxEl.classList.toggle('wd-lightbox-actual');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeLightbox();
    });
    document.body.appendChild(lightboxEl);
  }
  lightboxEl.querySelector('img').src = src;
  // Always open fitted, whatever the last picture was left as.
  lightboxEl.classList.remove('wd-lightbox-actual');
  lightboxEl.scrollTo(0, 0);
  lightboxEl.hidden = false;
}

/** Opens the paint tools on the picture that's showing, and stores
 * whatever comes back. This is how the word gets painted out of a
 * picture that arrived with it printed across the top — the generator
 * does that no matter how the prompt is worded, and on a def2word card
 * it reads as the answer. */
async function editImage(wrapEl, src) {
  const word = wrapEl.dataset.imageWord;
  const edited = await openImageEditor(src, { title: word });
  if (edited) await uploadImage(word, edited, wrapEl);
}

function showImage(wrapEl, src) {
  wrapEl.classList.remove('wd-image-missing');
  wrapEl.classList.add('wd-image-loaded');
  wrapEl.innerHTML = `
    <img class="wd-image" src="${src}" alt="" />
    <div class="wd-image-buttons">
      <button type="button" class="wd-image-edit-btn secondary">Edit</button>
      <button type="button" class="wd-image-replace-btn secondary">Replace</button>
    </div>
  `;
  wrapEl.querySelector('.wd-image').addEventListener('click', () => openLightbox(src));
  wrapEl.querySelector('.wd-image-edit-btn').addEventListener('click', () => editImage(wrapEl, src));
  wrapEl.querySelector('.wd-image-replace-btn').addEventListener('click', () => showMissing(wrapEl));
}

/** Finds every image slot placeholder (see imageSlotHtml) inside `root`
 * and brings it to life: checks whether a picture already exists for
 * that word, then shows either the picture (with a way to replace it)
 * or the copy-prompt/paste-a-picture flow. Call this once right after
 * setting innerHTML on anything that might contain image slots. */
export function mountImageSlots(root) {
  for (const wrapEl of root.querySelectorAll('[data-image-word]')) {
    const word = wrapEl.dataset.imageWord;
    // A preload that has already loaded has answered the very question
    // the probe below exists to ask, so don't ask it again: saves a
    // request, and saves the round-trip's worth of blank slot between
    // revealing an answer and seeing the picture, which is the whole
    // reason for preloading.
    //
    // Only a *successful* one, though. A preload that 404'd says
    // nothing lasting -- "no picture yet" is a fact with a short shelf
    // life, since the next thing you do about it is upload one. Trust
    // that and a word preloaded before its picture arrived is stuck
    // looking empty for the rest of the session, on every card that
    // shows it, with the picture sitting on the server the whole time.
    // Fall through and re-probe instead; a 404 costs almost nothing.
    const ready = preloaded.get(word);
    if (ready && ready.complete && ready.naturalWidth > 0) {
      showImage(wrapEl, ready.src);
      continue;
    }
    const probe = new Image();
    probe.onload = () => showImage(wrapEl, imageUrlFor(word));
    probe.onerror = () => showMissing(wrapEl);
    probe.src = imageUrlFor(word);
  }
}
