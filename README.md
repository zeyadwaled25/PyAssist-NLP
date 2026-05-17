# PyAssist - NLP AI Assistant

PyAssist is a robust, stateless Flask-based REST API designed to act as an expert Python code analyst. It provides functionalities to debug, explain, and optimize Python code using state-of-the-art LLMs. The system utilizes Google's Gemini as the primary AI provider and Groq (Llama 3) as a reliable fallback.

## 🚀 Features

- **Stateless REST API**: Clean architecture that prevents data leaks between users. Memory state is handled entirely by the client.
- **Dual AI Providers**: Uses Gemini (Flash) as the primary model and seamlessly falls back to Groq (Llama 3.1) if limits are reached.
- **Trace Logging**: Real-time insights into the processing lifecycle returned in the JSON response for front-end rendering.
- **Non-Blocking Rate Limiter**: A sliding-window rate limiter designed for a Flask backend.

## ⚙️ Prerequisites

- Python 3.8+
- API Keys for Google Gemini and Groq.

## 🛠️ Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/zeyadwaled25/PyAssist.git
   cd PyAssist
   ```

2. **Create and activate a virtual environment (optional but recommended):**
   ```bash
   python -m venv venv
   source venv/bin/activate  # On Windows use `venv\Scripts\activate`
   ```

3. **Install dependencies:**
   ```bash
   pip install -r requirements.txt
   ```

4. **Environment Variables:**
   Rename `.env.example` to `.env` and fill in your API keys:
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   GEMINI_MODEL=models/gemini-flash-latest
   GROQ_API_KEY=your_groq_api_key_here
   GROQ_MODEL=llama-3.1-8b-instant
   ```

## 🚀 Running the App

Start the Flask application:
```bash
python app.py
```

The server will start at `http://localhost:5000/`.

## 📡 API Endpoints

### `POST /api/analyze`
Main endpoint to submit code for analysis.

**Payload:**
```json
{
  "code": "def example(): pass",
  "task": "/fix",
  "conversation_history": []
}
```

**Response:**
```json
{
  "task": "fix",
  "result": "...",
  "provider": "Gemini",
  "elapsed": 1.25,
  "conversation_history": [ ... ],
  "trace_logs": [ ... ]
}
```

### `GET /api/health`
Check the health status and current configuration of the API.

## 📁 Project Structure

- `app.py`: Main Flask application.
- `requirements.txt`: Python dependencies.
- `static/`: Contains frontend static assets.
- `templates/`: Contains HTML templates for the UI.

## 📝 License

This project is open-source and available under the MIT License.
