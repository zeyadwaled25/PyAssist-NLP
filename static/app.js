// ======================================================================
// PyAssist -- Frontend (Stateless REST Architecture)
// ======================================================================
// KEY ARCHITECTURAL CHANGES:
//   1. Frontend owns conversation_history[] and sends it per request.
//   2. Backend returns updated conversation_history in every response.
//   3. HTTP 429 is handled with auto-retry countdown in the UI.
//   4. Backend trace_logs[] are rendered into the Trace Log panel.
// ======================================================================

// -- State ---------------------------------------------------------------
let currentTask = 'fix';
let traceOpen = false;
let traceEntries = [];
let conversationHistory = [];  // CLIENT-SIDE memory (sent with each request)

// -- DOM Refs ------------------------------------------------------------
const $ = id => document.getElementById(id);
const codeEditor     = $('codeEditor');
const lineNumbers    = $('lineNumbers');
const lineCount      = $('lineCount');
const charCount      = $('charCount');
const runBtn         = $('runBtn');
const btnLoader      = $('btnLoader');
const memoryCount    = $('memoryCount');
const memoryMax      = $('memoryMax');
const outputEmpty    = $('outputEmpty');
const outputLoading  = $('outputLoading');
const outputResult   = $('outputResult');
const outputError    = $('outputError');
const resultBody     = $('resultBody');
const resultTaskBadge= $('resultTaskBadge');
const copyResultBtn  = $('copyResultBtn');
const loadingText    = $('loadingText');
const loadingAttempt = $('loadingAttempt');
const traceBody      = $('traceBody');
const traceCount     = $('traceCount');
const traceLiveDot   = $('traceLiveDot');
const rateText       = $('rateText');
const rateDot        = $('rateDot');
const memoryBadge    = $('memoryBadge');
const memoryPanelBody= $('memoryPanelBody');
const memoryPanel    = $('memoryPanel');
const mainEl         = $('main');

// -- Init ----------------------------------------------------------------
function init() {
  updateLineNumbers();
  traceLocal('INFO', 'PyAssist UI initialized (Stateless REST mode)');
  fetchHealth();
}

async function fetchHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    traceLocal('INFO', `Backend connected | Primary: ${data.primary.provider} (${data.primary.model}) | Fallback: ${data.fallback.provider} (${data.fallback.model})`);
    traceLocal('INFO', `Rate limit: ${data.rate_limit} | Max memory: ${data.max_memory}`);
    memoryMax.textContent = data.max_memory;
    memoryCount.textContent = conversationHistory.length;
    rateDot.className = 'rate-dot';
    rateText.textContent = 'Ready';
  } catch (e) {
    traceLocal('ERROR', `Backend not reachable: ${e.message}`);
    rateDot.className = 'rate-dot danger';
    rateText.textContent = 'Offline';
  }
}

// -- Line Numbers --------------------------------------------------------
function updateLineNumbers() {
  const lines = codeEditor.value.split('\n').length;
  lineNumbers.textContent = Array.from({length: lines}, (_, i) => i + 1).join('\n');
  lineCount.textContent = `${lines} line${lines !== 1 ? 's' : ''}`;
  charCount.textContent = `${codeEditor.value.length} chars`;
}

codeEditor.addEventListener('input', updateLineNumbers);
codeEditor.addEventListener('scroll', () => {
  lineNumbers.scrollTop = codeEditor.scrollTop;
});
codeEditor.addEventListener('keydown', e => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = codeEditor.selectionStart;
    codeEditor.value = codeEditor.value.slice(0, s) + '    ' + codeEditor.value.slice(codeEditor.selectionEnd);
    codeEditor.selectionStart = codeEditor.selectionEnd = s + 4;
    updateLineNumbers();
  }
});

// -- Task Selection ------------------------------------------------------
document.querySelectorAll('.shortcut-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.shortcut-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTask = btn.dataset.task;
    traceLocal('INFO', `Task switched to /${currentTask}`);
  });
});

// -- Paste / Clear -------------------------------------------------------
$('pasteBtn').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    codeEditor.value = text;
    updateLineNumbers();
    showToast('Pasted from clipboard');
  } catch { showToast('Clipboard access denied'); }
});

$('clearCodeBtn').addEventListener('click', () => {
  codeEditor.value = '';
  updateLineNumbers();
  showToast('Code cleared');
});

// ========================================================================
// RUN  (calls /api/analyze with conversation_history)
// ========================================================================
runBtn.addEventListener('click', () => runAnalysis());

async function runAnalysis() {
  const code = codeEditor.value.trim();
  if (!code) { showToast('Please enter some code first'); return; }

  // UI: loading state
  setOutputState('loading');
  runBtn.disabled = true;
  btnLoader.style.display = 'block';
  $('btn-run-icon').style.display = 'none';
  $('btn-run-text').textContent = 'Running...';
  closeTraceBar();

  traceLocal('INFO', `=== Run started: task=/${currentTask}, ${code.split('\n').length} lines ===`);
  traceLocal('TRACE', `Sending to backend with ${conversationHistory.length} memory entries...`);
  const t0 = Date.now();

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
      traceLocal('WARN', 'Request timed out after 60s');
    }, 60000);

    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        task: `/${currentTask}`,
        conversation_history: conversationHistory   // STATELESS: sent per request
      }),
      signal: controller.signal
    }).finally(() => clearTimeout(timeoutId));

    const data = await res.json();

    // Inject backend trace_logs into the Trace Log panel
    if (data.trace_logs && Array.isArray(data.trace_logs)) {
      data.trace_logs.forEach(t => traceLocal(t.type, `[SERVER] ${t.msg}`));
    }

    // Handle HTTP 429 (Rate Limit)
    if (res.status === 429) {
      const retryAfter = data.retry_after || 5;
      traceLocal('WARN', `Rate limited by server. Auto-retrying in ${retryAfter}s...`);
      rateDot.className = 'rate-dot warn';
      rateText.textContent = 'Rate Limited';
      loadingText.textContent = `Rate limited. Retrying in ${Math.ceil(retryAfter)}s...`;
      loadingAttempt.textContent = 'Server is cooling down';

      // Auto-retry countdown
      await countdown(retryAfter);

      // Reset rate indicator and retry
      rateDot.className = 'rate-dot';
      rateText.textContent = 'Ready';
      resetRunButton();
      return runAnalysis();  // Recursive retry
    }

    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    const provider = data.provider || 'Gemini';
    traceLocal('TRACE', `Total round-trip: ${elapsed}s (backend: ${data.elapsed}s, provider: ${provider})`);

    // -- STATELESS MEMORY: Update client-side history from server response --
    if (data.conversation_history) {
      conversationHistory = data.conversation_history;
      traceLocal('TRACE', `Memory updated: ${conversationHistory.length} entries (client-side)`);
    }
    memoryCount.textContent = conversationHistory.length;

    // Show result badge with provider info
    const taskMap = {
      fix:      { label: '/FIX', color: 'var(--red)',   bg: 'var(--red-dim)' },
      explain:  { label: '/EXP', color: 'var(--cyan)',  bg: 'var(--cyan-dim)' },
      optimize: { label: '/OPT', color: 'var(--green)', bg: 'var(--green-dim)' }
    };
    const backendTask = data.task;
    const tm = taskMap[backendTask] || taskMap.fix;
    const providerLabel = ` (${provider})`;
    resultTaskBadge.textContent = tm.label + providerLabel;
    resultTaskBadge.style.cssText = `display:inline-block;color:${tm.color};background:${tm.bg};border:1px solid ${tm.color};`;

    parseAndRender(backendTask, data.result);
    setOutputState('result');
    copyResultBtn.style.display = '';
    copyResultBtn.dataset.text = data.result;
    showToast(`Done in ${elapsed}s via ${provider}`);

    // Render the memory panel with client-side data
    renderMemoryPanel(conversationHistory);

  } catch (e) {
    if (e.name === 'AbortError') {
      traceLocal('ERROR', 'Request aborted (timeout)');
      showError('Request timed out. The server took too long.');
    } else {
      traceLocal('ERROR', `Run failed: ${e.message}`);
      showError(e.message);
    }
    setOutputState('error');
  } finally {
    resetRunButton();
  }
}

function resetRunButton() {
  runBtn.disabled = false;
  btnLoader.style.display = 'none';
  $('btn-run-icon').style.display = '';
  $('btn-run-text').textContent = 'Run PyAssist';
}

// -- Countdown helper for 429 retry ------------------------------------
function countdown(seconds) {
  return new Promise(resolve => {
    let remaining = Math.ceil(seconds);
    const interval = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        clearInterval(interval);
        resolve();
      } else {
        loadingText.textContent = `Rate limited. Retrying in ${remaining}s...`;
      }
    }, 1000);
  });
}

// ========================================================================
// MEMORY PANEL  (now renders from client-side conversationHistory[])
// ========================================================================
function renderMemoryPanel(memoryArr) {
  if (!memoryArr || !memoryArr.length) {
    memoryPanelBody.innerHTML = '<div class="trace-empty">No memory entries yet.</div>';
    return;
  }
  memoryPanelBody.innerHTML = memoryArr.map((m) => `
    <div class="memory-entry">
      <div class="memory-entry-header">
        <span class="memory-task-tag" style="color:${taskColor(m.task)}">/${m.task}</span>
        <span class="memory-chars">${m.code.length}c code</span>
      </div>
      <div class="memory-entry-code">${escHtml(m.code.slice(0,200))}${m.code.length>200?'...':''}</div>
      <div class="memory-entry-resp">${escHtml(m.response.slice(0,150))}${m.response.length>150?'...':''}</div>
    </div>
  `).join('');
}

function taskColor(t) {
  return t === 'fix' ? 'var(--red)' : t === 'explain' ? 'var(--cyan)' : 'var(--green)';
}

$('clearMemoryBtn').addEventListener('click', () => {
  conversationHistory = [];
  memoryCount.textContent = 0;
  renderMemoryPanel([]);
  showToast('Memory cleared');
  traceLocal('INFO', 'Conversation history cleared (client-side)');
});

memoryBadge.addEventListener('click', () => {
  const mp = memoryPanel;
  if (mp.style.display === 'none' || !mp.style.display) {
    mp.style.display = 'flex';
    mp.style.flexDirection = 'column';
    renderMemoryPanel(conversationHistory);
  } else {
    mp.style.display = 'none';
  }
});

$('closeMemoryBtn').addEventListener('click', () => { memoryPanel.style.display = 'none'; });

// ========================================================================
// PARSE & RENDER RESULT
// ========================================================================
function parseAndRender(task, text) {
  if (text.trim().startsWith('INPUT_ERROR:')) {
    showError(text.trim());
    return;
  }

  resultBody.innerHTML = '';

  if (task === 'fix') {
    const fields = parseFields(text, ['Error Found','Error Type','Line Number','Explanation','Fixed Code']);
    fields.forEach(f => {
      const isCode = f.key === 'Fixed Code';
      const div = document.createElement('div');
      div.className = `result-field${isCode ? ' code-field' : ''}`;
      let val = escHtml(f.value);
      if (f.key === 'Error Found') val = f.value.toLowerCase().includes('yes') ? `<span class="badge-yes">Yes</span>` : `<span class="badge-no">No</span>`;
      if (f.key === 'Error Type') {
        const t = f.value.toLowerCase();
        val = `<span class="badge-${t === 'none' ? 'none' : t.includes('syntax') ? 'syntax' : t.includes('logic') ? 'logic' : t.includes('runtime') ? 'runtime' : 'style'}">${escHtml(f.value)}</span>`;
      }
      div.innerHTML = `<div class="result-field-label">${escHtml(f.key)}</div><div class="result-field-value">${isCode ? escHtml(f.value) : val}</div>`;
      resultBody.appendChild(div);
    });
  } else if (task === 'explain') {
    const fields = parseFields(text, ['Summary','Breakdown','Key Concepts','Example Output']);
    fields.forEach(f => {
      const div = document.createElement('div');
      div.className = 'result-field';
      div.innerHTML = `<div class="result-field-label">${escHtml(f.key)}</div><div class="result-field-value" style="white-space:pre-wrap">${escHtml(f.value)}</div>`;
      resultBody.appendChild(div);
    });
  } else if (task === 'optimize') {
    const fields = parseFields(text, ['Issues Found','Changes Made','Optimized Code']);
    fields.forEach(f => {
      const isCode = f.key === 'Optimized Code';
      const div = document.createElement('div');
      div.className = `result-field${isCode ? ' code-field' : ''}`;
      div.innerHTML = `<div class="result-field-label">${escHtml(f.key)}</div><div class="result-field-value" style="white-space:pre-wrap">${escHtml(f.value)}</div>`;
      resultBody.appendChild(div);
    });
  } else {
    const div = document.createElement('div');
    div.className = 'result-field';
    div.innerHTML = `<div class="result-field-label">Raw Response</div><div class="result-field-value" style="white-space:pre-wrap;font-family:var(--font-mono);font-size:12px">${escHtml(text)}</div>`;
    resultBody.appendChild(div);
  }

  // Fallback if nothing parsed
  if (!resultBody.children.length) {
    const div = document.createElement('div');
    div.className = 'result-field';
    div.innerHTML = `<div class="result-field-label">Response</div><div class="result-field-value" style="white-space:pre-wrap">${escHtml(text)}</div>`;
    resultBody.appendChild(div);
  }
}

function parseFields(text, keys) {
  const results = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const nextKey = keys[i + 1];
    const regex = new RegExp(`^${key}:\\s*`, 'm');
    const match = text.match(regex);
    if (!match) continue;
    const start = match.index + match[0].length;
    let end;
    if (nextKey) {
      const nextMatch = text.slice(start).match(new RegExp(`^${nextKey}:`, 'm'));
      end = nextMatch ? start + nextMatch.index : text.length;
    } else {
      end = text.length;
    }
    results.push({ key, value: text.slice(start, end).trim() });
  }
  return results;
}

// -- Copy Result ---------------------------------------------------------
copyResultBtn.addEventListener('click', () => {
  const text = copyResultBtn.dataset.text || '';
  navigator.clipboard.writeText(text).then(() => showToast('Copied to clipboard'));
});

// -- Output State --------------------------------------------------------
function setOutputState(state) {
  outputEmpty.style.display   = state === 'empty'   ? '' : 'none';
  outputLoading.style.display = state === 'loading' ? '' : 'none';
  outputResult.style.display  = state === 'result'  ? '' : 'none';
  outputError.style.display   = state === 'error'   ? '' : 'none';
  if (state === 'loading') {
    loadingText.textContent = 'Analyzing your code...';
    loadingAttempt.textContent = 'Waiting for server response';
  }
}

function showError(msg) { $('errorMsg').textContent = msg; setOutputState('error'); }

// -- Trace (local -- frontend only) --------------------------------------
function traceLocal(type, msg) {
  traceEntries.push({ type, msg, time: new Date().toLocaleTimeString('en-US', { hour12: false }) });
  const empty = traceBody.querySelector('.trace-empty');
  if (empty) empty.remove();

  const entry = document.createElement('div');
  entry.className = 'trace-entry';
  const tagMap = { TRACE:'tag-trace', WARN:'tag-warn', ERROR:'tag-error', RETRY:'tag-retry', INFO:'tag-info' };
  entry.innerHTML = `
    <span class="trace-time">${traceEntries.at(-1).time}</span>
    <span class="trace-tag ${tagMap[type] || 'tag-info'}">${type}</span>
    <span class="trace-msg">${escHtml(msg)}</span>`;
  traceBody.appendChild(entry);
  traceBody.scrollTop = traceBody.scrollHeight;
  traceCount.textContent = `${traceEntries.length} entries`;
  traceLiveDot.classList.add('active');
  clearTimeout(traceLiveDot._t);
  traceLiveDot._t = setTimeout(() => traceLiveDot.classList.remove('active'), 2000);
}

$('traceToggle').addEventListener('click', () => {
  traceOpen = !traceOpen;
  $('traceBar').classList.toggle('open', traceOpen);
  mainEl.classList.toggle('trace-open', traceOpen);
});

$('clearTraceBtn').addEventListener('click', e => {
  e.stopPropagation();
  traceEntries = [];
  traceBody.innerHTML = '<div class="trace-empty">No trace events yet.</div>';
  traceCount.textContent = '0 entries';
});

function openTraceBar() {
  if (!traceOpen) {
    traceOpen = true;
    $('traceBar').classList.add('open');
    mainEl.classList.add('trace-open');
  }
}

function closeTraceBar() {
  if (traceOpen) {
    traceOpen = false;
    $('traceBar').classList.remove('open');
    mainEl.classList.remove('trace-open');
  }
}

// -- Toast ---------------------------------------------------------------
let toastTimer;
function showToast(msg) {
  let toast = document.querySelector('.toast');
  if (!toast) { toast = document.createElement('div'); toast.className = 'toast'; document.body.appendChild(toast); }
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2500);
}

// -- Helpers -------------------------------------------------------------
function escHtml(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

// -- Keyboard Shortcuts --------------------------------------------------
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runBtn.click(); }
  if ((e.ctrlKey || e.metaKey) && e.key === '1') { $('btn-fix').click(); }
  if ((e.ctrlKey || e.metaKey) && e.key === '2') { $('btn-exp').click(); }
  if ((e.ctrlKey || e.metaKey) && e.key === '3') { $('btn-opt').click(); }
});

// -- Start ---------------------------------------------------------------
init();
