require('dotenv').config();

const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const pdfParse = require('pdf-parse');

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const TEXT_MODEL = process.env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile';
const VISION_MODEL =
  process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const PORT = process.env.PORT || 3000;

if (!GROQ_API_KEY) {
  console.error(
    'Missing GROQ_API_KEY. Copy backend/.env.example to backend/.env and add your key.'
  );
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '15mb' }));

// Basic abuse protection so a public deployment cannot drain your Groq quota.
app.use(
  '/api/',
  rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many requests. Please wait a minute and retry.' },
  })
);

// Serve the frontend from the same origin (no CORS needed, key stays server-side).
app.use(express.static(path.join(__dirname, '..', 'frontend')));
app.get('/', (_req, res) =>
  res.sendFile(path.join(__dirname, '..', 'frontend', 'answer_evaluator.html'))
);

async function groqChat({ model, messages, json = false, maxTokens = 1500 }) {
  const body = { model, messages, temperature: 0.2, max_tokens: maxTokens };
  if (json) body.response_format = { type: 'json_object' };

  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const e = new Error(err.error?.message || `Groq request failed (${res.status})`);
    e.status = res.status;
    throw e;
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

function parseJson(text) {
  const clean = text.replace(/```json|```/g, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start !== -1 && end > start) return JSON.parse(clean.slice(start, end + 1));
    throw new Error('Could not parse AI response');
  }
}

function sendError(res, err) {
  console.error('[error]', err.message);
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({ message: err.message || 'Something went wrong' });
}

// Evaluate an answer / compare against model answer. Returns parsed JSON.
app.post('/api/evaluate', async (req, res) => {
  try {
    const { prompt } = req.body || {};
    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ message: 'Missing prompt' });
    }

    const content = await groqChat({
      model: TEXT_MODEL,
      json: true,
      messages: [
        {
          role: 'system',
          content:
            'You are a strict but fair university examiner. Respond with a single valid JSON object only, following the exact structure requested.',
        },
        { role: 'user', content: prompt },
      ],
    });

    res.json({ result: parseJson(content) });
  } catch (err) {
    sendError(res, err);
  }
});

// Extract text from an uploaded PDF or image.
app.post('/api/extract', async (req, res) => {
  try {
    const { fileContent, fileType } = req.body || {};
    if (!fileContent || !fileType) {
      return res.status(400).json({ message: 'Missing file data' });
    }

    if (fileType === 'application/pdf') {
      const parsed = await pdfParse(Buffer.from(fileContent, 'base64'));
      const text = (parsed.text || '').trim();
      if (!text) {
        return res.status(422).json({
          message:
            'No text found in this PDF (it may be a scan). Upload it as a PNG/JPG image or paste the text.',
        });
      }
      return res.json({ text });
    }

    if (['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(fileType)) {
      const text = await groqChat({
        model: VISION_MODEL,
        maxTokens: 2000,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Transcribe all text in this image exactly as written. Return only the raw text, nothing else.',
              },
              {
                type: 'image_url',
                image_url: { url: `data:${fileType};base64,${fileContent}` },
              },
            ],
          },
        ],
      });
      return res.json({ text: text.trim() });
    }

    res.status(415).json({ message: 'Unsupported file type. Use PDF, PNG, or JPG.' });
  } catch (err) {
    sendError(res, err);
  }
});

app.listen(PORT, () => console.log(`EvalAI running at http://localhost:${PORT}`));
