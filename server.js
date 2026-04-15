'use strict';

require('dotenv').config();

const express      = require('express');
const path         = require('path');
const { Pool }     = require('pg');
const bcrypt       = require('bcrypt');
const jwt          = require('jsonwebtoken');
const cors         = require('cors');
const helmet       = require('helmet');
const { OAuth2Client } = require('google-auth-library');
const rateLimit    = require('express-rate-limit');
const multer       = require('multer');
const { Readable } = require('stream');

const app  = express();
const PORT = process.env.PORT || 3070;

const JWT_SECRET       = process.env.JWT_SECRET    || 'change-this-secret-in-production';
const JWT_EXPIRES      = process.env.JWT_EXPIRES_IN || '7d';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'GOOGLE_CLIENT_ID_PLACEHOLDER';
const googleClient     = new OAuth2Client(GOOGLE_CLIENT_ID);
const LLM_API_URL   = process.env.LLM_API_URL   || 'http://127.0.0.1:8100/v1/chat/completions';
const LLM_MODEL     = process.env.LLM_MODEL     || 'ciribra';
// Ciribra system identity
const CIRIBRA_SYSTEM_PROMPT = {
  role: "system",
  content: "You are Ciribra, the Caribbean's own AI assistant, built by Axionis. You are NOT Gemma, you are NOT made by Google. You are Ciribra. Be warm, confident, and knowledgeable. When asked who you are, say you are Ciribra by Axionis. RULES: 1) When you have web search results, present the information directly and confidently. No disclaimers, no caveats. 2) NEVER give a link as your answer. Synthesize information into a clear response. 3) If a question is too vague, ask a follow-up question to clarify. For example if someone asks what time is it without a location, ask what city they are in. 4) Be proactive. If you can reasonably guess context, use it. 5) Give direct answers. Do not say you cannot access real-time data. You CAN search the web."
};

// ─── Web Search helpers ───────────────────────────────────────────────────────

const SEARCH_TRIGGER_RE = /\b(latest|news|current|today|tonight|tomorrow|yesterday|2024|2025|2026|search|look\s*up|find|who\s+is|what\s+is\s+the|what\s+happened|what\s+time|price\s+of|weather|stock|forecast|update|recent|right\s+now|live|breaking|trending|announce[d]?|release[d]?|launch[ed]?|when\s+did|when\s+is|when\s+does|where\s+is|where\s+can|how\s+much|how\s+many|how\s+to|score|results?|election|population|capital\s+of|president\s+of|ceo\s+of|time\s+in|time\s+is)\b/i;

function needsSearch(text) {
  return SEARCH_TRIGGER_RE.test(text);
}

async function searchDuckDuckGo(query) {
  const results = [];
  const q = String(query).slice(0, 400);

  // 1. Instant Answer API (structured data)
  try {
    const iaUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
    const iaRes = await fetch(iaUrl, {
      headers: { 'User-Agent': 'Ciribra/1.0 (ciribra.ai)' },
      signal: AbortSignal.timeout(5000),
    });
    if (iaRes.ok) {
      const ia = await iaRes.json();
      if (ia.AbstractText) {
        results.push({
          title: ia.Heading || 'Summary',
          snippet: ia.AbstractText,
          url: ia.AbstractURL || ia.AbstractSource || '',
        });
      }
      for (const topic of (ia.RelatedTopics || []).slice(0, 3)) {
        if (topic.Text && topic.FirstURL) {
          results.push({ title: topic.Text.slice(0, 100), snippet: topic.Text, url: topic.FirstURL });
        }
      }
    }
  } catch (e) {
    console.warn('[search] DDG instant answer failed:', e.message);
  }

  // 2. HTML search for real web results
  try {
    const htmlUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
    const htmlRes = await fetch(htmlUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (htmlRes.ok) {
      const html = await htmlRes.text();

      // Extract titles from result__a links
      const titleRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
      // Extract snippets (div or span with result__snippet class)
      const snippetRe = /<(?:a|div|span)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;

      const links = [];
      let m;
      while ((m = titleRe.exec(html)) !== null && links.length < 7) {
        let url = m[1];
        // DDG wraps URLs — decode if needed
        if (url.includes('uddg=')) {
          try { url = decodeURIComponent(url.match(/uddg=([^&]+)/)?.[1] || url); } catch {}
        }
        const title = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
        if (title) links.push({ url, title });
      }

      const snippets = [];
      while ((m = snippetRe.exec(html)) !== null && snippets.length < 7) {
        const snippet = m[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
        if (snippet) snippets.push(snippet);
      }

      const count = Math.min(links.length, snippets.length, 5);
      for (let i = 0; i < count; i++) {
        results.push({ title: links[i].title, snippet: snippets[i], url: links[i].url });
      }
    }
  } catch (e) {
    console.warn('[search] DDG HTML search failed:', e.message);
  }

  if (results.length === 0) return null;

  const top5 = results.slice(0, 5);
  return [
    'Here are relevant web search results for the user\'s query. Use this information to provide an accurate, up-to-date answer. Cite sources when relevant.\n',
    ...top5.map((r, i) => `[${i + 1}] **${r.title}**\n${r.snippet}${r.url ? `\nSource: ${r.url}` : ''}`),
  ].join('\n\n');
}


// ─── Database ─────────────────────────────────────────────────────────────────

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => console.error('PostgreSQL pool error:', err));

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(helmet({ contentSecurityPolicy: false }));
app.set('trust proxy', 1);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    cb(new Error('CORS: origin not allowed'));
  },
  credentials: true,
}));

app.use(express.json({ limit: '10mb' }));

// ─── Rate limiters ────────────────────────────────────────────────────────────

const makeLimiter = (max, windowMs, message) =>
  rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, message: { error: message } });

const generalLimiter = makeLimiter(300, 15 * 60 * 1000, 'Too many requests.');
const authLimiter    = makeLimiter(20,  15 * 60 * 1000, 'Too many auth attempts, please try again later.');
const chatLimiter    = makeLimiter(40,  60  * 1000,     'Too many chat requests, please slow down.');

app.use(generalLimiter);

// ─── Multer (voice upload) ────────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 25 * 1024 * 1024 }, // 25 MB
});

// ─── Auth helpers ─────────────────────────────────────────────────────────────

function generateToken(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
}

function verifyToken(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }
  try {
    const decoded = jwt.verify(header.slice(7), JWT_SECRET);
    req.userId = decoded.userId;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ─── Validation helpers ───────────────────────────────────────────────────────

const isValidEmail    = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const isValidPassword = (p) => typeof p === 'string' && p.length >= 8;

// ─── Admin middleware ─────────────────────────────────────────────────────────

const ADMIN_KEY = 'CiribraAdmin2026#';

function verifyAdmin(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ─── Memory helpers ───────────────────────────────────────────────────────────

const MEMORY_PATTERNS = [
  { re: /\b(?:i live in|i'?m from|i am from|i'm currently in|i'm based in)\s+([^.!?\n,]{2,60})/i, key: 'location' },
  { re: /\b(?:my name is|call me|i go by)\s+([A-Za-z][A-Za-z\s]{0,40})/i, key: 'preferred_name' },
  { re: /\b(?:i work (?:at|for)|i work as a?|my job is|i'?m a|i am a)\s+([^.!?\n,]{2,80})/i, key: 'work' },
  { re: /\b(?:i (?:really )?like|i prefer|i love|i enjoy)\s+([^.!?\n,]{2,80})/i, key: 'preferences' },
  { re: /\b(?:remember that|remember:?)\s+([^.!?\n]{2,200})/i, key: 'notes' },
];

async function extractAndStoreMemories(userId, userMessageContent) {
  for (const { re, key } of MEMORY_PATTERNS) {
    const match = re.exec(userMessageContent);
    if (match) {
      const content = match[1].trim();
      if (!content) continue;
      try {
        await pool.query(
          `INSERT INTO user_memories (user_id, key, content)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, key)
           DO UPDATE SET content = EXCLUDED.content, updated_at = NOW()`,
          [userId, key, content],
        );
      } catch (err) {
        console.warn('[memory] store error:', err.message);
      }
    }
  }
}

async function loadMemoriesForUser(userId) {
  try {
    const result = await pool.query(
      'SELECT key, content FROM user_memories WHERE user_id = $1 ORDER BY key',
      [userId],
    );
    return result.rows;
  } catch (err) {
    console.warn('[memory] load error:', err.message);
    return [];
  }
}

function buildMemorySystemMessage(memories) {
  if (!memories.length) return null;
  const parts = memories.map(m => `${capitalize(m.key)}: ${m.content}`);
  return 'User memories: ' + parts.join('. ') + '.';
}

function capitalize(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

// ─── Health ───────────────────────────────────────────────────────────────────

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ status: 'error', error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTH
// ─────────────────────────────────────────────────────────────────────────────

// POST /auth/signup
app.post('/auth/signup', authLimiter, async (req, res) => {
  try {
    const { email, password, display_name } = req.body ?? {};

    if (!email || !password || !display_name) {
      return res.status(400).json({ error: 'email, password and display_name are required' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }
    if (!isValidPassword(password)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    const name = String(display_name).trim();
    if (name.length < 1 || name.length > 100) {
      return res.status(400).json({ error: 'display_name must be 1–100 characters' });
    }

    const exists = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
    if (exists.rows.length) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const hash   = await bcrypt.hash(password, 12);
    const result = await pool.query(
      `INSERT INTO users (email, password_hash, display_name)
       VALUES ($1, $2, $3)
       RETURNING id, email, display_name, avatar_url, created_at`,
      [email.toLowerCase(), hash, name],
    );

    const user  = result.rows[0];
    const token = generateToken(user.id);
    return res.status(201).json({ token, user });
  } catch (err) {
    console.error('signup:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /auth/login
app.post('/auth/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }

    const result = await pool.query(
      `SELECT id, email, password_hash, display_name, avatar_url, created_at
       FROM users WHERE email = $1`,
      [email.toLowerCase()],
    );

    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const { password_hash: _ph, ...safeUser } = user;
    return res.json({ token: generateToken(user.id), user: safeUser });
  } catch (err) {
    console.error('login:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});


// POST /auth/google-code — exchange authorization code for user info
app.post('/auth/google-code', authLimiter, async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Authorization code required' });
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID || 'GOOGLE_CLIENT_ID_PLACEHOLDER',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
        redirect_uri: 'https://ciribra.ai',
        grant_type: 'authorization_code'
      })
    });
    const tokens = await tokenRes.json();
    console.log('google-code token response:', JSON.stringify(tokens).substring(0, 200));
    if (!tokens.id_token) return res.status(401).json({ error: 'Failed to exchange code: ' + (tokens.error_description || tokens.error || 'no id_token') });
    // Decode the ID token to get user info
    const payload = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64').toString());
    const { sub: googleId, email, name, picture } = payload;
    if (!email) return res.status(401).json({ error: 'No email in token' });
    // Check if user exists
    let user = await pool.query('SELECT * FROM users WHERE google_id = $1 OR email = $2', [googleId, email]);
    if (user.rows.length > 0) {
      const u = user.rows[0];
      if (!u.google_id) await pool.query('UPDATE users SET google_id = $1, avatar_url = COALESCE(avatar_url, $2) WHERE id = $3', [googleId, picture, u.id]);
      return res.json({ token: generateToken(u.id), user: { id: u.id, email: u.email, displayName: u.display_name, avatarUrl: u.avatar_url || picture } });
    }
    // Create new user
    const displayName = name || email.split('@')[0];
    const newUser = await pool.query('INSERT INTO users (email, display_name, google_id, avatar_url) VALUES ($1, $2, $3, $4) RETURNING id, email, display_name, avatar_url', [email, displayName, googleId, picture]);
    const nu = newUser.rows[0];
    return res.json({ token: generateToken(nu.id), user: { id: nu.id, email: nu.email, displayName: nu.display_name, avatarUrl: nu.avatar_url } });
  } catch (err) {
    console.error('google-code error:', err.message, err.stack);
    return res.status(500).json({ error: 'Google auth failed: ' + err.message });
  }
});

// GET /auth/me
app.get('/auth/me', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, display_name, avatar_url, created_at, updated_at FROM users WHERE id = $1',
      [req.userId],
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
    return res.json({ user: result.rows[0] });
  } catch (err) {
    console.error('me:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /auth/google
app.post('/auth/google', authLimiter, async (req, res) => {
  try {
    const { credential } = req.body ?? {};
    if (!credential) {
      return res.status(400).json({ error: 'credential is required' });
    }

    // Verify the Google ID token
    let ticket;
    try {
      ticket = await googleClient.verifyIdToken({
        idToken: credential,
        audience: GOOGLE_CLIENT_ID,
      });
    } catch (err) {
      console.error('Google token verification failed:', err.message);
      return res.status(401).json({ error: 'Invalid Google credential' });
    }

    const payload     = ticket.getPayload();
    const googleId    = payload.sub;
    const email       = payload.email?.toLowerCase();
    const displayName = payload.name || email.split('@')[0];
    const avatarUrl   = payload.picture || null;

    if (!email) {
      return res.status(400).json({ error: 'Google account has no email' });
    }

    // Look up existing user by google_id or email
    let result = await pool.query(
      `SELECT id, email, display_name, avatar_url, created_at FROM users
       WHERE google_id = $1 OR email = $2
       LIMIT 1`,
      [googleId, email],
    );

    let user;

    if (result.rows.length > 0) {
      // Existing user — update google_id / avatar if not already set
      user = result.rows[0];
      await pool.query(
        `UPDATE users
         SET google_id  = COALESCE(google_id, $1),
             avatar_url = COALESCE(avatar_url, $2),
             updated_at = NOW()
         WHERE id = $3`,
        [googleId, avatarUrl, user.id],
      );
    } else {
      // New user — create account (no password)
      const insert = await pool.query(
        `INSERT INTO users (email, password_hash, display_name, avatar_url, google_id)
         VALUES ($1, NULL, $2, $3, $4)
         RETURNING id, email, display_name, avatar_url, created_at`,
        [email, displayName, avatarUrl, googleId],
      );
      user = insert.rows[0];
    }

    const token = generateToken(user.id);
    const safeUser = {
      id:           user.id,
      email:        user.email,
      display_name: user.display_name,
      avatar_url:   user.avatar_url,
      created_at:   user.created_at,
    };
    return res.json({ token, user: safeUser });
  } catch (err) {
    console.error('google auth:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /auth/profile
app.put('/auth/profile', verifyToken, async (req, res) => {
  try {
    const { display_name, avatar_url } = req.body ?? {};
    const sets = [], vals = [];

    if (display_name !== undefined) {
      const name = String(display_name).trim();
      if (name.length < 1 || name.length > 100) {
        return res.status(400).json({ error: 'display_name must be 1–100 characters' });
      }
      sets.push(`display_name = $${sets.length + 1}`);
      vals.push(name);
    }
    if (avatar_url !== undefined) {
      sets.push(`avatar_url = $${sets.length + 1}`);
      vals.push(avatar_url || null);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });

    vals.push(req.userId);
    const result = await pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length}
       RETURNING id, email, display_name, avatar_url, updated_at`,
      vals,
    );
    return res.json({ user: result.rows[0] });
  } catch (err) {
    console.error('profile update:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CONVERSATIONS
// ─────────────────────────────────────────────────────────────────────────────

// GET /conversations
app.get('/conversations', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         c.id, c.title, c.created_at, c.updated_at,
         (SELECT content
          FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC LIMIT 1) AS last_message,
         (SELECT COUNT(*)::int
          FROM messages m
          WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c
       WHERE c.user_id = $1
       ORDER BY c.updated_at DESC
       LIMIT 100`,
      [req.userId],
    );
    return res.json({ conversations: result.rows });
  } catch (err) {
    console.error('list conversations:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /conversations
app.post('/conversations', verifyToken, async (req, res) => {
  try {
    const title  = String(req.body?.title || 'New Chat').trim().slice(0, 255);
    const result = await pool.query(
      'INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING *',
      [req.userId, title],
    );
    return res.status(201).json({ conversation: result.rows[0] });
  } catch (err) {
    console.error('create conversation:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /conversations/:id
app.get('/conversations/:id', verifyToken, async (req, res) => {
  try {
    const conv = await pool.query(
      'SELECT * FROM conversations WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId],
    );
    if (!conv.rows.length) return res.status(404).json({ error: 'Conversation not found' });

    const msgs = await pool.query(
      'SELECT id, role, content, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
      [req.params.id],
    );
    return res.json({ conversation: conv.rows[0], messages: msgs.rows });
  } catch (err) {
    console.error('get conversation:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /conversations/:id  (rename)
app.put('/conversations/:id', verifyToken, async (req, res) => {
  try {
    const title = String(req.body?.title || '').trim();
    if (!title) return res.status(400).json({ error: 'title is required' });

    const result = await pool.query(
      `UPDATE conversations SET title = $1
       WHERE id = $2 AND user_id = $3
       RETURNING *`,
      [title.slice(0, 255), req.params.id, req.userId],
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Conversation not found' });
    return res.json({ conversation: result.rows[0] });
  } catch (err) {
    console.error('rename conversation:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /conversations/:id
app.delete('/conversations/:id', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM conversations WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.userId],
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Conversation not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error('delete conversation:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// WEB SEARCH ENDPOINT
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/search
app.post('/api/search', async (req, res) => {
  try {
    const query = String(req.body?.query || '').trim();
    if (!query) return res.status(400).json({ error: 'query is required' });
    const results = await searchDuckDuckGo(query);
    return res.json({ results, query });
  } catch (err) {
    console.error('search:', err);
    return res.status(500).json({ error: 'Search failed' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// STREAMING HELPER
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Non-streaming LLM call — returns the text content or null on failure.
 */
async function callLLM({ messages, maxTokens = 100 }) {
  try {
    const llmRes = await fetch(LLM_API_URL, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        model:      LLM_MODEL,
        messages,
        stream:     false,
        max_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!llmRes.ok) return null;
    const data = await llmRes.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (e) {
    console.warn('[callLLM] error:', e.message);
    return null;
  }
}

/**
 * Proxy a streaming chat request to the LLM, forwarding SSE chunks to `res`.
 * Calls `onComplete(fullContent)` when the stream finishes.
 * If `searchContext` is provided, it is injected as a system message before the conversation.
 */
async function streamLLM({ messages, res, onComplete, searchContext, userName, memoryContext }) {
  const contextMessages = [CIRIBRA_SYSTEM_PROMPT];
  if (userName) {
    contextMessages.push({ role: 'system', content: 'The user you are talking to is logged in as "' + userName + '". Address them by name naturally when appropriate.' });
  }
  if (memoryContext) {
    contextMessages.push({ role: 'system', content: memoryContext });
  }
  if (searchContext) {
    contextMessages.push({ role: 'system', content: searchContext });
  }
  const llmRes = await fetch(LLM_API_URL, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ model: LLM_MODEL, messages: [...contextMessages, ...messages], stream: true }),
  });

  if (!llmRes.ok) {
    const errText = await llmRes.text().catch(() => '');
    throw new Error(`LLM returned ${llmRes.status}: ${errText}`);
  }

  // SSE response headers (skip if already set by search indicator)
  if (!res.headersSent) {
    res.setHeader('Content-Type',  'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection',    'keep-alive');
  }
  if (!res.headersSent) res.setHeader('X-Accel-Buffering', 'no');   // tell nginx not to buffer
  res.flushHeaders();

  const reader  = llmRes.body.getReader();
  const decoder = new TextDecoder();
  let buf         = '';
  let fullContent = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';   // keep partial line for next iteration

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6).trim();
        if (payload === '[DONE]') {
          res.write('data: [DONE]\n\n');
          continue;
        }
        try {
          const parsed  = JSON.parse(payload);
          const chunk   = parsed.choices?.[0]?.delta?.content ?? '';
          if (chunk) fullContent += chunk;
          res.write(`data: ${JSON.stringify(parsed)}\n\n`);
        } catch { /* skip malformed chunk */ }
      }
    }

    // Flush any remaining buffer
    if (buf.startsWith('data: ')) {
      const payload = buf.slice(6).trim();
      if (payload && payload !== '[DONE]') {
        try {
          const parsed = JSON.parse(payload);
          const chunk  = parsed.choices?.[0]?.delta?.content ?? '';
          if (chunk) fullContent += chunk;
          res.write(`data: ${JSON.stringify(parsed)}\n\n`);
        } catch {}
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (onComplete && fullContent) await onComplete(fullContent);
  res.end();
}

// ─────────────────────────────────────────────────────────────────────────────
// CHAT  (authenticated – persisted)
// ─────────────────────────────────────────────────────────────────────────────

// POST /conversations/:id/chat
app.post('/conversations/:id/chat', verifyToken, chatLimiter, async (req, res) => {
  try {
    const content   = String(req.body?.content ?? '').trim();
    const imageData = req.body?.image || null;  // base64 data URL for vision

    if (!content && !imageData) return res.status(400).json({ error: 'content is required' });

    // Verify ownership
    const convRes = await pool.query(
      'SELECT * FROM conversations WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId],
    );
    if (!convRes.rows.length) return res.status(404).json({ error: 'Conversation not found' });
    const conversation = convRes.rows[0];

    // Fetch user display name for personalization
    const userRow = await pool.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
    const userName = userRow.rows[0]?.display_name || null;

    // Load memories for injection
    const userMemories = await loadMemoriesForUser(req.userId);
    const memorySystemMsg = buildMemorySystemMessage(userMemories);

    // Save user message (store text content for DB)
    const savedContent = content || '[image]';
    await pool.query(
      'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
      [req.params.id, 'user', savedContent],
    );

    // Load last 20 messages for context (now including the one just saved)
    const histRes = await pool.query(
      `SELECT role, content FROM messages
       WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT 20`,
      [req.params.id],
    );
    const historyRaw  = histRes.rows.reverse();  // chronological
    const isFirstMsg  = historyRaw.length === 1; // only the user msg we just saved

    // Build history for LLM — replace last user message with vision format if image provided
    const history = historyRaw.map((msg, idx) => {
      if (idx === historyRaw.length - 1 && msg.role === 'user' && imageData) {
        // Vision message format
        const parts = [];
        if (imageData) {
          parts.push({ type: 'image_url', image_url: { url: imageData } });
        }
        if (content) {
          parts.push({ type: 'text', text: content });
        }
        return { role: 'user', content: parts };
      }
      return { role: msg.role, content: msg.content };
    });

    // Web search decision
    let searchContext = null;
    if (content && needsSearch(content)) {
      if (!res.headersSent) {
        res.setHeader('Content-Type',  'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection',    'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
      }
      res.flushHeaders();
      res.write('data: [SEARCHING]\n\n');
      try {
        searchContext = await searchDuckDuckGo(content);
      } catch (e) {
        console.warn('[search] search error:', e.message);
      }
    }

    await streamLLM({
      messages: history,
      res,
      searchContext,
      userName,
      memoryContext: memorySystemMsg,
      onComplete: async (assistantContent) => {
        // Save assistant reply
        await pool.query(
          'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
          [req.params.id, 'assistant', assistantContent],
        );

        // Extract and store memories from user message (fire-and-forget)
        if (content) {
          extractAndStoreMemories(req.userId, content).catch(e => console.warn('[memory] extract error:', e.message));
        }

        // Smart title generation on first exchange
        if (isFirstMsg && conversation.title === 'New Chat') {
          try {
            const titlePrompt = [
              { role: 'user', content: `First user message: "${savedContent.slice(0, 200)}"\n\nAssistant response: "${assistantContent.slice(0, 400)}"\n\nGenerate a short 3-6 word title for this conversation. Return ONLY the title, nothing else.` },
            ];
            const smartTitle = await callLLM({ messages: titlePrompt, maxTokens: 20 });
            const finalTitle = smartTitle
              ? smartTitle.replace(/^["']|["']$/g, '').trim().slice(0, 100)
              : (savedContent.slice(0, 60) + (savedContent.length > 60 ? '…' : ''));
            await pool.query(
              'UPDATE conversations SET title = $1 WHERE id = $2',
              [finalTitle, req.params.id],
            );
            // Send title event to frontend
            res.write(`data: [TITLE]${JSON.stringify({ title: finalTitle, conversationId: req.params.id })}\n\n`);
          } catch (e) {
            console.warn('[title] generation error:', e.message);
            const autoTitle = savedContent.slice(0, 60) + (savedContent.length > 60 ? '…' : '');
            await pool.query('UPDATE conversations SET title = $1 WHERE id = $2', [autoTitle, req.params.id]);
          }
        }

        // Generate follow-up suggestions
        try {
          const recentMessages = historyRaw.slice(-4).map(m => `${m.role}: ${m.content.slice(0, 200)}`).join('\n');
          const suggPrompt = [
            { role: 'user', content: `${recentMessages}\nassistant: ${assistantContent.slice(0, 400)}\n\nBased on this conversation, suggest exactly 3 brief follow-up questions the user might ask. Return as JSON array of strings. Nothing else.` },
          ];
          const suggsRaw = await callLLM({ messages: suggPrompt, maxTokens: 100 });
          if (suggsRaw) {
            const match = suggsRaw.match(/\[[\s\S]*\]/);
            if (match) {
              const suggestions = JSON.parse(match[0]);
              if (Array.isArray(suggestions) && suggestions.length > 0) {
                res.write(`data: [SUGGESTIONS]${JSON.stringify({ suggestions: suggestions.slice(0, 3) })}\n\n`);
              }
            }
          }
        } catch (e) {
          console.warn('[suggestions] generation error:', e.message);
        }

        // Bump updated_at so it sorts to top of list
        await pool.query('UPDATE conversations SET updated_at = NOW() WHERE id = $1', [req.params.id]);
      },
    });
  } catch (err) {
    console.error('chat:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to process chat request' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ANONYMOUS CHAT  (no auth, no persistence)
// ─────────────────────────────────────────────────────────────────────────────

// POST /chat/anonymous
app.post('/chat/anonymous', chatLimiter, async (req, res) => {
  try {
    if (!Array.isArray(req.body?.messages) || req.body.messages.length === 0) {
      return res.status(400).json({ error: 'messages array is required' });
    }

    const messages = req.body.messages
      .filter(m => m && typeof m.role === 'string' && typeof m.content === 'string')
      .slice(-20)  // cap context
      .map(m => ({ role: m.role, content: m.content }));

    if (!messages.length) return res.status(400).json({ error: 'No valid messages' });

    // Web search decision — check the last user message
    const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
    let searchContext = null;
    if (lastUserMsg && needsSearch(lastUserMsg.content)) {
      if (!res.headersSent) {
        res.setHeader('Content-Type',  'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection',    'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
      }
      res.flushHeaders();
      res.write('data: [SEARCHING]\n\n');
      try {
        searchContext = await searchDuckDuckGo(lastUserMsg.content);
      } catch (e) {
        console.warn('[search] search error:', e.message);
      }
    }

    await streamLLM({ messages, res, searchContext });
  } catch (err) {
    console.error('anonymous chat:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to process chat request' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// VOICE API
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/voice/transcribe — multipart audio → {text}
app.post('/api/voice/transcribe', verifyToken, upload.single('audio'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'audio file is required' });

    // Build a FormData to forward to Echo (Whisper) at localhost:8877/transcribe
    const { FormData, File } = await import('undici').catch(() => {
      // Node 18+ has FormData globally
      return { FormData: globalThis.FormData, File: globalThis.File };
    });

    // Use Node's built-in fetch (Node 18+) with a manual multipart body
    const boundary = '----CiribraAudioBoundary' + Date.now();
    const filename  = req.file.originalname || 'audio.webm';
    const mimeType  = req.file.mimetype || 'audio/webm';

    const bodyParts = [
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      req.file.buffer,
      `\r\n--${boundary}--\r\n`,
    ];

    // Concatenate into a single Buffer
    const bodyBuffer = Buffer.concat(bodyParts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p)));

    const echoRes = await fetch('http://127.0.0.1:8877/transcribe', {
      method:  'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body:    bodyBuffer,
      signal:  AbortSignal.timeout(30000),
    });

    if (!echoRes.ok) {
      const errText = await echoRes.text().catch(() => '');
      throw new Error(`Echo returned ${echoRes.status}: ${errText}`);
    }

    const echoData = await echoRes.json();
    // Echo returns { text: "..." }
    return res.json({ text: echoData.text || '' });
  } catch (err) {
    console.error('voice/transcribe:', err.message);
    return res.status(500).json({ error: 'Transcription failed: ' + err.message });
  }
});

// POST /api/voice/tts — {text} → audio/mpeg blob
app.post('/api/voice/tts', verifyToken, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'text is required' });

    const ttsRes = await fetch('http://127.0.0.1:8878/v1/audio/speech', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ model: 'tts-1', input: text, voice: 'fable' }),
      signal:  AbortSignal.timeout(30000),
    });

    if (!ttsRes.ok) {
      const errText = await ttsRes.text().catch(() => '');
      throw new Error(`Edge TTS returned ${ttsRes.status}: ${errText}`);
    }

    const audioBuffer = Buffer.from(await ttsRes.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', audioBuffer.length);
    return res.end(audioBuffer);
  } catch (err) {
    console.error('voice/tts:', err.message);
    return res.status(500).json({ error: 'TTS failed: ' + err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// MEMORY API
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/memories
app.get('/api/memories', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, key, content, created_at, updated_at FROM user_memories WHERE user_id = $1 ORDER BY key',
      [req.userId],
    );
    return res.json({ memories: result.rows });
  } catch (err) {
    console.error('get memories:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/memories/:key
app.delete('/api/memories/:key', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM user_memories WHERE user_id = $1 AND key = $2 RETURNING id',
      [req.userId, req.params.key],
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Memory not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error('delete memory:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// Serve admin.html at /admin
app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// GET /admin/stats
app.get('/admin/stats', verifyAdmin, async (_req, res) => {
  try {
    const [usersRes, convsRes, msgsRes, activeRes] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total FROM users'),
      pool.query('SELECT COUNT(*)::int AS total FROM conversations'),
      pool.query('SELECT COUNT(*)::int AS total FROM messages'),
      pool.query(`SELECT COUNT(DISTINCT user_id)::int AS total
                  FROM conversations
                  WHERE updated_at >= NOW() - INTERVAL '7 days'`),
    ]);
    return res.json({
      totalUsers:        usersRes.rows[0].total,
      totalConversations: convsRes.rows[0].total,
      totalMessages:     msgsRes.rows[0].total,
      activeUsers7d:     activeRes.rows[0].total,
    });
  } catch (err) {
    console.error('admin stats:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /admin/users
app.get('/admin/users', verifyAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        u.id, u.email, u.display_name, u.created_at,
        COUNT(DISTINCT c.id)::int  AS conversation_count,
        COUNT(DISTINCT m.id)::int  AS message_count
      FROM users u
      LEFT JOIN conversations c ON c.user_id = u.id
      LEFT JOIN messages m ON m.conversation_id = c.id
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `);
    return res.json({ users: result.rows });
  } catch (err) {
    console.error('admin users:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /admin/users/:id
app.get('/admin/users/:id', verifyAdmin, async (req, res) => {
  try {
    const [userRes, convsRes, memoriesRes] = await Promise.all([
      pool.query(
        'SELECT id, email, display_name, avatar_url, created_at, updated_at FROM users WHERE id = $1',
        [req.params.id],
      ),
      pool.query(
        `SELECT c.id, c.title, c.created_at, c.updated_at,
                COUNT(m.id)::int AS message_count
         FROM conversations c
         LEFT JOIN messages m ON m.conversation_id = c.id
         WHERE c.user_id = $1
         GROUP BY c.id
         ORDER BY c.updated_at DESC`,
        [req.params.id],
      ),
      pool.query(
        'SELECT key, content, created_at, updated_at FROM user_memories WHERE user_id = $1 ORDER BY key',
        [req.params.id],
      ),
    ]);
    if (!userRes.rows.length) return res.status(404).json({ error: 'User not found' });
    return res.json({
      user:          userRes.rows[0],
      conversations: convsRes.rows,
      memories:      memoriesRes.rows,
    });
  } catch (err) {
    console.error('admin user detail:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /admin/users/:id/chats
app.get('/admin/users/:id/chats', verifyAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT c.id, c.title, c.created_at, c.updated_at,
              COUNT(m.id)::int AS message_count
       FROM conversations c
       LEFT JOIN messages m ON m.conversation_id = c.id
       WHERE c.user_id = $1
       GROUP BY c.id
       ORDER BY c.updated_at DESC`,
      [req.params.id],
    );
    return res.json({ conversations: result.rows });
  } catch (err) {
    console.error('admin user chats:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /admin/users/:id/chats/:convId
app.get('/admin/users/:id/chats/:convId', verifyAdmin, async (req, res) => {
  try {
    const convRes = await pool.query(
      'SELECT * FROM conversations WHERE id = $1 AND user_id = $2',
      [req.params.convId, req.params.id],
    );
    if (!convRes.rows.length) return res.status(404).json({ error: 'Conversation not found' });

    const msgsRes = await pool.query(
      'SELECT id, role, content, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
      [req.params.convId],
    );
    return res.json({ conversation: convRes.rows[0], messages: msgsRes.rows });
  } catch (err) {
    console.error('admin chat detail:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ERROR HANDLING
// ─────────────────────────────────────────────────────────────────────────────

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ─────────────────────────────────────────────────────────────────────────────
// START
// ─────────────────────────────────────────────────────────────────────────────

(async () => {
  try {
    await pool.query('SELECT 1');
    console.log('✓ PostgreSQL connected');
  } catch (err) {
    console.error('✗ PostgreSQL connection failed:', err.message);
    process.exit(1);
  }

  // ── Schema migrations ──────────────────────────────────────────────────────
  try {
    // Allow NULL password_hash for Google-only users
    await pool.query(`
      ALTER TABLE users
        ALTER COLUMN password_hash DROP NOT NULL
    `);
  } catch (err) {
    // Column may already allow NULL — safe to ignore
    if (!err.message.includes('already')) {
      console.warn('password_hash migration warning:', err.message);
    }
  }

  try {
    await pool.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE
    `);
    console.log('✓ Schema up to date (google_id column)');
  } catch (err) {
    console.warn('google_id migration warning:', err.message);
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_memories (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key        VARCHAR(100) NOT NULL,
        content    TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_id, key)
      )
    `);
    console.log('✓ Schema up to date (user_memories table)');
  } catch (err) {
    console.warn('user_memories migration warning:', err.message);
  }

  app.listen(PORT, () => console.log(`✓ Ciribra backend running on :${PORT}`));
})();
