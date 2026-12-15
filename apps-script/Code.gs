/**
 * FieldForge -> Google Drive video upload (Google Apps Script web app).
 *
 * The FieldForge PWA (static, on GitHub Pages) cannot hold a Google credential, so
 * this small script runs AS YOU inside your own Google account and does the Drive
 * write. The app sends each clip in small chunks; this script relays them to a
 * Drive "resumable upload" session, so large clips and flaky connections work.
 *
 * Nothing secret lives in the web page or in this repository. Anyone who has the
 * web app URL could upload videos into your Drive, so keep the URL private and
 * (optionally) set a Script Property UPLOAD_TOKEN and type the same value into the
 * app (Export tab). See apps-script/README.md for the 2-minute setup.
 *
 * Where files go (your existing folders are found automatically, wherever they are in Drive):
 *   01_Intake_Media / UP8 Specimen Photos + Vids / <Rock ID> /   <- same layout the photo job uses
 *   01_Intake_Media / UP8 Specimen Photos + Vids / _Videos (no Rock ID yet) / <locality> /
 * The second form is used when the specimen has no Rock ID yet. Missing folders are created
 * (at the top of My Drive if 01_Intake_Media does not exist yet).
 * To use a different place, set the Script Property ROOT_FOLDER_ID to a folder's ID.
 */

var ROOT_PATH = ['01_Intake_Media', 'UP8 Specimen Photos + Vids'];
var UNASSIGNED_FOLDER = '_Videos (no Rock ID yet)';
var MAX_BYTES = 150 * 1024 * 1024;     // refuse anything larger
var CHUNK_UNIT = 256 * 1024;            // Drive needs every non-final chunk to be a multiple of this
var SESSION_TTL_MS = 6 * 24 * 3600 * 1000;  // Drive upload sessions last a week; forget ours after 6 days
var UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';

function doGet(e) {
  var p = (e && e.parameter) || {};
  var need = prop_('UPLOAD_TOKEN');
  var out = { ok: true, service: 'fieldforge-video-upload', version: 1, maxBytes: MAX_BYTES, tokenRequired: !!need };
  if (need && p.token !== need) { out.authorized = false; return json_(out); }
  out.authorized = true;
  try {
    var root = rootFolder_(false);
    out.rootFound = !!root;
    out.rootName = root ? root.getName() : null;
  } catch (err) { out.rootFound = false; out.rootError = String(err && err.message || err); }
  return json_(out);
}

function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); }
  catch (err) { return fail_('bad_request', 'The request was not valid JSON.'); }
  var need = prop_('UPLOAD_TOKEN');
  if (need && req.token !== need) return fail_('auth', 'Wrong or missing upload token.');
  try {
    switch (req.action) {
      case 'start':  return start_(req);
      case 'chunk':  return chunk_(req);
      case 'status': return status_(req);
      default:       return fail_('bad_request', 'Unknown action.');
    }
  } catch (err) {
    return fail_('server', String(err && err.message || err));
  }
}

// ---- actions -------------------------------------------------------------------------

function start_(req) {
  var size = Number(req.size);
  var mime = String(req.mime || 'video/mp4');
  if (!isFinite(size) || size <= 0) return fail_('bad_request', 'Missing file size.');
  if (size > MAX_BYTES) return fail_('too_large', 'That clip is larger than the ' + Math.round(MAX_BYTES / 1048576) + ' MB limit.');
  if (!/^video\//i.test(mime)) return fail_('bad_type', 'Only video files can be uploaded.');
  purgeOldSessions_();

  var folder = targetFolder_(req.rockId, req.locality);
  var name = fileName_(req, mime);

  // Same specimen sent twice (e.g. the app lost the reply): don't create a duplicate.
  var existing = folder.getFilesByName(name);
  while (existing.hasNext()) {
    var f = existing.next();
    if (!f.isTrashed() && f.getSize() === size) return json_({ ok: true, done: true, fileId: f.getId(), url: viewUrl_(f.getId()), name: name, folder: folder.getName() });
  }

  var res = UrlFetchApp.fetch(UPLOAD_API + '?uploadType=resumable&supportsAllDrives=true&fields=id,name', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size) },
    payload: JSON.stringify({ name: name, parents: [folder.getId()], appProperties: { fieldforgeSpecimen: String(req.specimenId || ''), rockId: String(req.rockId || '') } }),
    muteHttpExceptions: true,
    followRedirects: false
  });
  if (res.getResponseCode() !== 200) return fail_('drive', 'Drive refused to start the upload (HTTP ' + res.getResponseCode() + '). ' + snippet_(res));
  var session = header_(res, 'Location');
  if (!session) return fail_('drive', 'Drive did not return an upload session.');

  var uploadId = Utilities.getUuid();
  PropertiesService.getScriptProperties().setProperty('up_' + uploadId, JSON.stringify({ session: session, size: size, mime: mime, name: name, folder: folder.getName(), at: Date.now() }));
  return json_({ ok: true, uploadId: uploadId, name: name, folder: folder.getName(), chunkUnit: CHUNK_UNIT });
}

function chunk_(req) {
  var meta = session_(req.uploadId);
  if (!meta) return fail_('expired', 'This upload session is unknown or expired.');
  var offset = Number(req.offset);
  var bytes = Utilities.base64Decode(String(req.data || ''));
  var len = bytes.length;
  if (!isFinite(offset) || offset < 0 || len === 0) return fail_('bad_request', 'Bad chunk.');
  var end = offset + len;                       // exclusive
  if (end > meta.size) return fail_('bad_request', 'Chunk goes past the end of the file.');
  if (end < meta.size && len % CHUNK_UNIT !== 0) return fail_('bad_request', 'Chunk size must be a multiple of 256 KiB.');

  var r = UrlFetchApp.fetch(meta.session, {
    method: 'put',
    contentType: meta.mime,
    payload: bytes,
    headers: { 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + meta.size },
    muteHttpExceptions: true,
    followRedirects: false
  });
  return afterPut_(req.uploadId, meta, r);
}

function status_(req) {
  var meta = session_(req.uploadId);
  if (!meta) return fail_('expired', 'This upload session is unknown or expired.');
  var r = UrlFetchApp.fetch(meta.session, {
    method: 'put',
    contentType: meta.mime,
    payload: '',
    headers: { 'Content-Range': 'bytes */' + meta.size },
    muteHttpExceptions: true,
    followRedirects: false
  });
  return afterPut_(req.uploadId, meta, r);
}

function afterPut_(uploadId, meta, r) {
  var code = r.getResponseCode();
  if (code === 308) {                                   // resume incomplete: Drive says how much it has
    var range = header_(r, 'Range');                    // e.g. "bytes=0-2097151"
    var m = range && /bytes=0-(\d+)/.exec(range);
    return json_({ ok: true, received: m ? Number(m[1]) + 1 : 0 });
  }
  if (code === 200 || code === 201) {                   // finished
    var file = {};
    try { file = JSON.parse(r.getContentText()); } catch (err) { /* keep {} */ }
    PropertiesService.getScriptProperties().deleteProperty('up_' + uploadId);
    return json_({ ok: true, done: true, received: meta.size, fileId: file.id, url: viewUrl_(file.id), name: meta.name, folder: meta.folder });
  }
  if (code === 404 || code === 410) return fail_('expired', 'Drive no longer has this upload session.');
  return fail_('drive', 'Drive returned HTTP ' + code + '. ' + snippet_(r));
}

// ---- helpers -------------------------------------------------------------------------

function targetFolder_(rockId, locality) {
  var root = rootFolder_(true);
  var rid = cleanName_(rockId);
  if (rid) return child_(root, rid, true);
  var holder = child_(root, UNASSIGNED_FOLDER, true);
  return child_(holder, cleanName_(locality) || 'Unassigned', true);
}

// Where the video folders live. Order of preference:
//   1. Script Property ROOT_FOLDER_ID (explicit choice).
//   2. An existing "01_Intake_Media" > "UP8 Specimen Photos + Vids" folder ANYWHERE in your Drive
//      (the one the photo job already uses; it does not have to be at the top of My Drive).
//   3. Otherwise the pair is created at the top of My Drive on the first upload.
function rootFolder_(create) {
  var id = prop_('ROOT_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  var found = findExistingRoot_();
  if (found) return found;
  var cur = DriveApp.getRootFolder();
  for (var i = 0; i < ROOT_PATH.length; i++) {
    cur = child_(cur, ROOT_PATH[i], create);
    if (!cur) return null;
  }
  return cur;
}

function findExistingRoot_() {
  var it = DriveApp.getFoldersByName(ROOT_PATH[1]), best = null;
  while (it.hasNext()) {
    var f = it.next();
    if (f.isTrashed()) continue;
    var parents = f.getParents(), ok = false;
    while (parents.hasNext()) {
      var p = parents.next();
      if (p.getName() === ROOT_PATH[0] && !p.isTrashed()) { ok = true; break; }
    }
    if (ok && (!best || f.getLastUpdated() > best.getLastUpdated())) best = f;
  }
  return best;
}

// Find a sub-folder by exact name (newest if there are duplicates); optionally create it.
function child_(parent, name, create) {
  var it = parent.getFoldersByName(name), best = null;
  while (it.hasNext()) {
    var f = it.next();
    if (!best || f.getLastUpdated() > best.getLastUpdated()) best = f;
  }
  if (best) return best;
  return create ? parent.createFolder(name) : null;
}

function cleanName_(v) { return String(v || '').replace(/[^A-Za-z0-9_\/ .\-]/g, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 80); }

function fileName_(req, mime) {
  var base = cleanName_(req.rockId) || ('NOID-' + (cleanName_(req.locality) || 'Unassigned'));
  var short = String(req.specimenId || '').replace(/[^A-Za-z0-9]/g, '').slice(-8) || String(Date.now());
  var ext = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-m4v': 'm4v', 'video/3gpp': '3gp' }[mime.split(';')[0].toLowerCase()] || 'mp4';
  return base.replace(/\//g, '-') + '_video_' + short + '.' + ext;
}

function session_(uploadId) {
  var raw = PropertiesService.getScriptProperties().getProperty('up_' + uploadId);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (err) { return null; }
}

function purgeOldSessions_() {
  var props = PropertiesService.getScriptProperties(), all = props.getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('up_') !== 0) return;
    try { if (now - JSON.parse(all[k]).at > SESSION_TTL_MS) props.deleteProperty(k); } catch (err) { props.deleteProperty(k); }
  });
}

function header_(resp, name) {
  var h = resp.getAllHeaders ? resp.getAllHeaders() : resp.getHeaders();
  for (var k in h) if (k.toLowerCase() === name.toLowerCase()) return Array.isArray(h[k]) ? h[k][0] : h[k];
  return null;
}
function snippet_(resp) { try { return String(resp.getContentText()).slice(0, 200); } catch (err) { return ''; } }
function viewUrl_(id) { return id ? 'https://drive.google.com/file/d/' + id + '/view' : ''; }
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function fail_(code, msg) { return json_({ ok: false, code: code, error: msg }); }
