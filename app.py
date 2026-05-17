"""
PyAssist - Flask Backend (Stateless REST API)
==============================================
Refactored from the CLI/Colab pipeline for production HTTP use.

Architecture Decisions:
  1. NO CLI BLOCKING   - No while-loop, no input(), no getpass().
                         Single POST /api/analyze endpoint accepts JSON.
  2. STATELESS MEMORY  - No global memory list. The frontend sends
                         conversation_history[] with each request.
                         This prevents data leaks between users.
  3. NON-BLOCKING RATE - No time.sleep() in rate_limiter().
                         Returns HTTP 429 immediately; the frontend
                         handles the retry/wait UI.
  4. TRACE LOGGING     - All [TRACE]/[INFO]/[WARN]/[ERROR] messages are
                         collected into a list and returned in the JSON
                         response so the UI Trace Log panel can render them.
"""

import os
import time
import sys
from flask import Flask, request, jsonify, render_template
from google import genai
from groq import Groq
from dotenv import load_dotenv

load_dotenv()

# -- Flask App --------------------------------------------------------
app = Flask(__name__, static_folder="static", template_folder="templates")

# -- Provider Config ---------------------------------------------------
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
GEMINI_MODEL   = os.getenv("GEMINI_MODEL", "models/gemini-flash-latest")

GROQ_API_KEY   = os.getenv("GROQ_API_KEY", "")
GROQ_MODEL     = os.getenv("GROQ_MODEL", "llama-3.1-8b-instant")

# -- Rate Limiter Config -----------------------------------------------
MAX_REQUESTS   = 10
WINDOW_SECONDS = 15
MAX_MEMORY     = 3

# -- Sliding Window State (server-global, safe for single-worker dev) --
request_times = []

# -- API Clients -------------------------------------------------------
gemini_client = genai.Client(api_key=GEMINI_API_KEY)
groq_client   = Groq(api_key=GROQ_API_KEY)

print(f"[INIT] Primary  : Gemini ({GEMINI_MODEL})")
print(f"[INIT] Fallback : Groq   ({GROQ_MODEL})")


# ======================================================================
# TRACE COLLECTOR  (Architectural Change #4)
# ======================================================================
class TraceCollector:
    """
    Collects all trace/log messages during a single request lifecycle.
    Instead of printing to the terminal (invisible to the user),
    every message is appended to self.traces and returned in the
    JSON response for the frontend Trace Log panel.
    """

    def __init__(self):
        self.traces = []

    def log(self, tag, msg):
        ts = time.strftime("%H:%M:%S")
        self.traces.append({"type": tag, "msg": msg, "time": ts})
        # Also print to server terminal (safe for Windows cp1252)
        safe = f"[{tag}] {msg}".encode(
            sys.stdout.encoding or "utf-8", errors="replace"
        ).decode(sys.stdout.encoding or "utf-8", errors="replace")
        print(safe)

    def get_all(self):
        return list(self.traces)


# ======================================================================
# RATE LIMITER  (Architectural Change #3 - Non-Blocking)
# ======================================================================
def rate_limiter(tc):
    """
    Sliding-window rate limiter.
    CRITICAL CHANGE: Instead of time.sleep() which blocks the Flask
    worker thread, we raise an exception that the endpoint catches
    and returns as HTTP 429.
    """
    global request_times
    now = time.time()

    # Prune timestamps outside the sliding window
    request_times = [t for t in request_times if now - t < WINDOW_SECONDS]
    tc.log("TRACE", f"Requests in last {WINDOW_SECONDS}s: {len(request_times)}")

    if len(request_times) >= MAX_REQUESTS:
        wait = WINDOW_SECONDS - (now - request_times[0])
        tc.log("WARN", f"Rate limit hit! Retry after {wait:.1f}s")
        raise RateLimitExceeded(wait)

    request_times.append(time.time())
    tc.log("TRACE", "Request allowed")


class RateLimitExceeded(Exception):
    """Custom exception so the endpoint can return 429."""

    def __init__(self, retry_after):
        self.retry_after = retry_after


# ======================================================================
# TASK DETECTOR  (from notebook - unchanged)
# ======================================================================
def detect_task(user_input):
    user_input = user_input.lower().strip()
    if user_input in ["/fix", "fix"]:
        return "fix"
    elif user_input in ["/exp", "explain", "exp"]:
        return "explain"
    elif user_input in ["/opt", "optimize", "opt"]:
        return "optimize"
    else:
        return "fix"


# ======================================================================
# STATELESS MEMORY  (Architectural Change #2)
# ======================================================================
def get_memory_context(conversation_history):
    """
    Build the memory context string from the conversation_history
    list that the FRONTEND sends with each request.
    No global state is used -- fully stateless.
    """
    if not conversation_history:
        return ""

    context = ""
    for i, item in enumerate(conversation_history):
        code = item.get("code", "")
        # Truncate to prevent token bloat (same as notebook)
        if len(code) > 300:
            code = code[:300] + "\n...[truncated]"
        context += (
            f"\nPrevious Interaction {i+1}:\n"
            f"Task: {item.get('task', 'unknown')}\n"
            f"Code:\n{code}\n"
            f"Response:\n{item.get('response', '')}\n"
        )
    return context


# ======================================================================
# PROMPT BUILDER  (from notebook - adapted for stateless memory)
# ======================================================================
def build_prompt(task, code, conversation_history, tc):
    memory_context = get_memory_context(conversation_history)

    strict_rules = """
STRICT RULES (read first):
1. Return ONLY the structured format shown below.
2. Do NOT add any markdown fences or extra conversational text.
3. If the input is not Python code, respond with one line: INPUT_ERROR: <reason>
"""
    base = (
        f"You are PyAssist, an expert Python code analyst.\n"
        f"{strict_rules}\n"
        f"Conversation History:\n{memory_context}\n"
    )

    if task == "fix":
        example = (
            "\n=== EXAMPLE ===\n"
            "Input:  def add(a b):\n    retun a + b\n"
            "Output:\nError Found: yes\nError Type: SyntaxError\n"
            "Line Number: 1\nExplanation: Missing comma between parameters.\n"
            "Fixed Code:\ndef add(a, b):\n    return a + b\n"
            "=== END EXAMPLE ===\n"
        )
        fmt = (
            "\nTASK: Debug and fix every error in the actual code provided below.\n"
            "OUTPUT FORMAT (copy exactly):\n"
            "Error Found: <yes|no>\nError Type: <Type>\nLine Number: <int>\n"
            "Explanation: <paragraph>\nFixed Code:\n<runnable Python code>"
        )
    elif task == "explain":
        example = (
            "\n=== EXAMPLE ===\n"
            "Input:  print('hi')\nOutput:\nSummary: Prints a greeting.\n"
            "Breakdown:\n1. print() outputs to console.\n"
            "Key Concepts: print function\nExample Output: hi\n"
            "=== END EXAMPLE ===\n"
        )
        fmt = (
            "\nTASK: Explain the actual code provided below simply.\n"
            "OUTPUT FORMAT (copy exactly):\n"
            "Summary: <sentence>\nBreakdown:\n<steps>\n"
            "Key Concepts: <concepts>\nExample Output: <output>"
        )
    elif task == "optimize":
        example = (
            "\n=== EXAMPLE ===\n"
            "Input:  x = list()\nOutput:\nIssues Found: unnecessary function call\n"
            "Changes Made:\n- Used [] instead of list()\n"
            "Optimized Code:\nx = []\n"
            "=== END EXAMPLE ===\n"
        )
        fmt = (
            "\nTASK: Improve performance of the actual code below (PEP 8).\n"
            "OUTPUT FORMAT (copy exactly):\n"
            "Issues Found: <areas>\nChanges Made:\n- <change>\n"
            "Optimized Code:\n<runnable Python code>"
        )
    else:
        raise ValueError(f"Unknown task '{task}'")

    # Add explicit line numbers so the model reports correct lines
    numbered_code = "\n".join(
        f"{i+1}: {line}" for i, line in enumerate(code.splitlines())
    ) if code.strip() else "1: # (no code provided)"

    actual_task = (
        f'\n\n=== ACTUAL CODE TO ANALYZE ===\n'
        f'(Line numbers are provided for reference. Use them in your response.)\n'
        f'{numbered_code}\n'
        f'\nNow produce your response using the format above -- nothing else.'
    )

    prompt = base + example + fmt + actual_task
    tc.log("TRACE", f"Prompt built: task={task}, {len(code.splitlines())} lines, {len(prompt)} chars")
    return prompt


# ======================================================================
# FALLBACK API CALL  (from notebook - adapted, no sleep on retry)
# ======================================================================
def call_api_with_fallback(prompt, tc):
    """
    Tries Gemini (primary) up to 2 attempts, then Groq (fallback)
    up to 2 attempts. Returns (result_text, provider_name).
    """
    provider = "Gemini"

    # -- Phase 1: Gemini (Primary) --
    tc.log("TRACE", "--- Attempting Primary Provider: GEMINI ---")
    for attempt in range(1, 3):
        try:
            tc.log("INFO", f"[TRY {attempt}/2] Gemini")
            rate_limiter(tc)
            response = gemini_client.models.generate_content(
                model=GEMINI_MODEL, contents=prompt
            )
            tc.log("TRACE", f"[GEMINI] Response received ({len(response.text)} chars)")
            return response.text, "Gemini"
        except RateLimitExceeded:
            raise  # Let the endpoint handle 429
        except Exception as e:
            tc.log("WARN", f"[GEMINI] Attempt {attempt} failed: {str(e)[:150]}")
            if attempt < 2:
                tc.log("RETRY", "Will retry Gemini...")

    # -- Phase 2: Groq (Fallback) --
    provider = "Groq"
    tc.log("WARN", "Gemini failed entirely. Switching to Fallback: GROQ")

    # Groq's llama-3.1-8b-instant has a smaller context window (~6K tokens).
    # If the prompt is too large, truncate it to avoid 413 errors.
    GROQ_MAX_CHARS = 12000
    groq_prompt = prompt
    if len(prompt) > GROQ_MAX_CHARS:
        overflow = len(prompt) - GROQ_MAX_CHARS
        tc.log("WARN", f"Prompt too large for Groq ({len(prompt)} chars). Truncating code by {overflow} chars.")
        # Truncate by cutting the middle of the CODE section, keeping structure
        groq_prompt = prompt[:GROQ_MAX_CHARS] + "\n...[truncated for Groq token limit]\n"

    for attempt in range(1, 3):
        try:
            tc.log("INFO", f"[TRY {attempt}/2] Groq")
            rate_limiter(tc)
            chat = groq_client.chat.completions.create(
                messages=[{"role": "user", "content": groq_prompt}],
                model=GROQ_MODEL,
            )
            result = chat.choices[0].message.content
            tc.log("TRACE", f"[GROQ] Response received ({len(result)} chars)")
            return result, "Groq"
        except RateLimitExceeded:
            raise
        except Exception as e:
            tc.log("ERROR", f"[GROQ] Attempt {attempt} failed: {str(e)[:150]}")
            if attempt < 2:
                tc.log("RETRY", "Will retry Groq...")

    return "Failed to get a response from both providers.", "None"


# ======================================================================
# FLASK ROUTES
# ======================================================================

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/analyze", methods=["POST"])
def analyze():
    """
    Main endpoint  (Architectural Change #1 - replaces the CLI while-loop).

    Expected JSON payload:
    {
      "code": "def foo(): ...",
      "task": "/fix",
      "conversation_history": [
        {"task": "fix", "code": "...", "response": "..."},
        ...
      ]
    }

    Returns JSON:
    {
      "task": "fix",
      "result": "...",
      "provider": "Gemini",
      "elapsed": 2.31,
      "conversation_history": [...updated...],
      "trace_logs": [...]
    }
    """
    tc = TraceCollector()
    data = request.get_json() or {}

    code       = (data.get("code") or "").strip()
    task_input = (data.get("task") or "/fix").strip()
    history    = data.get("conversation_history") or []

    # -- Validate --
    if not code:
        tc.log("ERROR", "No code entered.")
        return jsonify({"error": "No code entered", "trace_logs": tc.get_all()}), 400

    # -- Detect task --
    task = detect_task(task_input)
    tc.log("TRACE", f"Task detected: {task}")
    tc.log("TRACE", f"Code received: {len(code.splitlines())} lines, {len(code)} chars")
    tc.log("TRACE", f"Memory entries received: {len(history)}")

    # -- Build prompt (uses stateless conversation_history) --
    prompt = build_prompt(task, code, history, tc)

    # -- Call API with fallback --
    try:
        t0 = time.time()
        result, provider_used = call_api_with_fallback(prompt, tc)
        elapsed = time.time() - t0
    except RateLimitExceeded as e:
        tc.log("WARN", f"Rate limit exceeded. Retry after {e.retry_after:.1f}s")
        return jsonify({
            "error": "Rate limit exceeded. Please wait and try again.",
            "retry_after": round(e.retry_after, 1),
            "trace_logs": tc.get_all()
        }), 429

    tc.log("TRACE", f"Response received in {elapsed:.2f}s (provider: {provider_used})")

    # -- Validate response --
    if not result or not result.strip():
        tc.log("ERROR", "Empty response from model.")
        return jsonify({"error": "Empty response from model", "trace_logs": tc.get_all()}), 502

    if "Failed to get a response" in result:
        tc.log("ERROR", "All providers failed.")
        return jsonify({"error": result, "trace_logs": tc.get_all()}), 502

    # -- Update conversation history (stateless: build new list, return it) --
    # Truncate code for memory (same logic as notebook)
    truncated_code = code if len(code) < 300 else code[:300] + "\n...[truncated]"
    updated_history = list(history) + [{
        "task": task,
        "code": truncated_code,
        "response": result
    }]
    # FIFO: keep only last MAX_MEMORY entries
    if len(updated_history) > MAX_MEMORY:
        updated_history = updated_history[-MAX_MEMORY:]

    tc.log("TRACE", f"Memory updated: {len(updated_history)}/{MAX_MEMORY} entries")
    tc.log("INFO", f"=== Done: task={task.upper()}, provider={provider_used}, elapsed={elapsed:.2f}s ===")

    return jsonify({
        "task": task,
        "result": result,
        "provider": provider_used,
        "elapsed": round(elapsed, 2),
        "conversation_history": updated_history,
        "trace_logs": tc.get_all()
    })


@app.route("/api/health", methods=["GET"])
def health():
    return jsonify({
        "status": "ok",
        "primary":  {"provider": "Gemini", "model": GEMINI_MODEL},
        "fallback": {"provider": "Groq",   "model": GROQ_MODEL},
        "max_memory": MAX_MEMORY,
        "rate_limit": f"{MAX_REQUESTS} req / {WINDOW_SECONDS}s"
    })


# -- Run ---------------------------------------------------------------
if __name__ == "__main__":
    print("=" * 50)
    print("[*] PyAssist Flask Server (Stateless API)")
    print(f"    Primary  : Gemini ({GEMINI_MODEL})")
    print(f"    Fallback : Groq   ({GROQ_MODEL})")
    print(f"    Memory   : {MAX_MEMORY} entries (client-side)")
    print(f"    Rate     : {MAX_REQUESTS} req / {WINDOW_SECONDS}s")
    print("=" * 50)
    app.run(debug=True, host="0.0.0.0", port=5000)
