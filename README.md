# NovaChat — Modern AI Chatbot

A ChatGPT-inspired dark-themed AI chatbot built with HTML, CSS, JavaScript, Node.js, Express, and the Google Gemini API.

## Features
- Modern dark UI with collapsible sidebar and conversation history (`localStorage`)
- Real-time Server-Sent Events (SSE) streaming responses from Google Gemini
- Automatic model fallback (`gemini-flash-lite-latest` → `gemini-3.5-flash-lite` → `gemini-3.5-flash`)
- Markdown formatting (headings, lists, bold/italic, inline code, and fenced code blocks with copy buttons)
- Responsive layout for desktop and mobile devices

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create a `.env` file from the example:
   ```bash
   cp .env.example .env
   ```
   Add your Google Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) to `.env`:
   ```env
   GEMINI_API_KEY=your_actual_api_key
   GEMINI_MODEL=gemini-flash-lite-latest
   PORT=5500
   ```

3. Start the server:
   ```bash
   npm start
   ```

4. Open `http://localhost:5500/` in your browser.

## Deploy Publicly (Render — Free Tier)

1. Sign in at [render.com](https://render.com) with your GitHub account.
2. Click **New +** → **Web Service** and select your `AI-CHATBOX` repository.
3. Render reads `render.yaml` automatically (or set **Build Command**: `npm install`, **Start Command**: `npm start`).
4. Under **Environment Variables**, add `GEMINI_API_KEY` with your Gemini API key.
5. Click **Deploy Web Service** to get your public `https://...onrender.com` URL.
