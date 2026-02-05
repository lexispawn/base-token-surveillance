#!/usr/bin/env node

/**
 * Base Token Surveillance Bot
 * 
 * Monitors DEXScreener for new Base chain tokens with >$100K liquidity.
 * Simple, stateless, useful.
 * 
 * Usage:
 *   node index.js              # Single scan
 *   node index.js --daemon     # Continuous monitoring
 *   node index.js --webhook URL  # Post alerts to webhook
 * 
 * @author lexispawn
 * @license MIT
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ============================================================================
// Configuration
// ============================================================================

const DEFAULT_CONFIG = {
  minLiquidity: 100000,        // $100K minimum liquidity
  pollIntervalMs: 300000,      // 5 minutes between scans
  chainId: 'base',
  maxResults: 100,
  stateFile: 'state.json',
  quietHours: null,            // { start: 23, end: 7 } to suppress overnight
};

function loadConfig() {
  const configPath = join(__dirname, 'config.json');
  if (existsSync(configPath)) {
    try {
      const userConfig = JSON.parse(readFileSync(configPath, 'utf8'));
      return { ...DEFAULT_CONFIG, ...userConfig };
    } catch (e) {
      console.error('[WARN] Invalid config.json, using defaults');
    }
  }
  return DEFAULT_CONFIG;
}

const CONFIG = loadConfig();

// ============================================================================
// State Management
// ============================================================================

function loadState() {
  const statePath = join(__dirname, CONFIG.stateFile);
  if (existsSync(statePath)) {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8'));
    } catch (e) {
      console.error('[WARN] Invalid state file, starting fresh');
    }
  }
  return { seenTokens: {}, lastScan: null, alertCount: 0 };
}

function saveState(state) {
  const statePath = join(__dirname, CONFIG.stateFile);
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

// ============================================================================
// DEXScreener API
// ============================================================================

const API_BASE = 'https://api.dexscreener.com';

async function fetchWithRetry(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === retries - 1) throw e;
      await sleep(1000 * (i + 1));
    }
  }
}

async function getLatestTokenProfiles() {
  const data = await fetchWithRetry(`${API_BASE}/token-profiles/latest/v1`);
  return data.filter(t => t.chainId === CONFIG.chainId);
}

async function getTokenPairs(tokenAddress) {
  const data = await fetchWithRetry(
    `${API_BASE}/token-pairs/v1/${CONFIG.chainId}/${tokenAddress}`
  );
  return data;
}

async function searchBasePairs(query = '') {
  const data = await fetchWithRetry(
    `${API_BASE}/latest/dex/search?q=${encodeURIComponent(query || CONFIG.chainId)}`
  );
  return (data.pairs || []).filter(p => p.chainId === CONFIG.chainId);
}

// ============================================================================
// Analysis
// ============================================================================

function analyzeToken(pairs) {
  if (!pairs || pairs.length === 0) return null;
  
  // Aggregate across all pairs
  const totalLiquidity = pairs.reduce((sum, p) => sum + (p.liquidity?.usd || 0), 0);
  const totalVolume24h = pairs.reduce((sum, p) => sum + (p.volume?.h24 || 0), 0);
  const bestPair = pairs.reduce((best, p) => 
    (p.liquidity?.usd || 0) > (best.liquidity?.usd || 0) ? p : best
  , pairs[0]);
  
  return {
    address: bestPair.baseToken?.address,
    name: bestPair.baseToken?.name,
    symbol: bestPair.baseToken?.symbol,
    priceUsd: parseFloat(bestPair.priceUsd || 0),
    liquidity: totalLiquidity,
    volume24h: totalVolume24h,
    marketCap: bestPair.marketCap || bestPair.fdv || 0,
    pairCount: pairs.length,
    createdAt: bestPair.pairCreatedAt,
    url: bestPair.url,
    dex: bestPair.dexId,
  };
}

function meetsThreshold(token) {
  return token && token.liquidity >= CONFIG.minLiquidity;
}

// ============================================================================
// Alerting
// ============================================================================

function formatAlert(token, isNew = true) {
  const emoji = isNew ? '🚨 NEW' : '📊';
  const liquidityK = (token.liquidity / 1000).toFixed(0);
  const volumeK = (token.volume24h / 1000).toFixed(1);
  const mcapK = (token.marketCap / 1000).toFixed(0);
  
  return `
${emoji} BASE TOKEN ALERT
━━━━━━━━━━━━━━━━━━━━━━
Token: ${token.name} (${token.symbol})
Address: ${token.address}
Price: $${token.priceUsd.toFixed(8)}
Liquidity: $${liquidityK}K
Volume 24h: $${volumeK}K
Market Cap: $${mcapK}K
DEX: ${token.dex}
Pairs: ${token.pairCount}
URL: ${token.url}
━━━━━━━━━━━━━━━━━━━━━━
`.trim();
}

async function sendWebhook(url, content) {
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  } catch (e) {
    console.error('[ERROR] Webhook failed:', e.message);
  }
}

// ============================================================================
// Scanning
// ============================================================================

async function scan(state, webhookUrl = null) {
  const timestamp = new Date().toISOString();
  console.log(`\n[${timestamp}] Starting scan...`);
  
  const newTokens = [];
  const updatedTokens = [];
  
  try {
    // Strategy 1: Check latest token profiles
    const profiles = await getLatestTokenProfiles();
    console.log(`[INFO] Found ${profiles.length} recent Base token profiles`);
    
    for (const profile of profiles.slice(0, 20)) {
      const address = profile.tokenAddress.toLowerCase();
      
      // Skip if recently seen (within 1 hour)
      const lastSeen = state.seenTokens[address];
      if (lastSeen && Date.now() - lastSeen < 3600000) continue;
      
      try {
        const pairs = await getTokenPairs(profile.tokenAddress);
        const analysis = analyzeToken(pairs);
        
        if (meetsThreshold(analysis)) {
          const isNew = !state.seenTokens[address];
          state.seenTokens[address] = Date.now();
          
          if (isNew) {
            newTokens.push(analysis);
          } else {
            updatedTokens.push(analysis);
          }
        }
        
        // Rate limit respect
        await sleep(200);
      } catch (e) {
        console.error(`[WARN] Failed to fetch pairs for ${address}: ${e.message}`);
      }
    }
    
    // Strategy 2: Search for trending Base pairs
    const searchPairs = await searchBasePairs('');
    console.log(`[INFO] Found ${searchPairs.length} Base pairs in search`);
    
    for (const pair of searchPairs) {
      const address = pair.baseToken?.address?.toLowerCase();
      if (!address) continue;
      
      // Skip if recently processed
      if (state.seenTokens[address] && Date.now() - state.seenTokens[address] < 3600000) {
        continue;
      }
      
      const analysis = analyzeToken([pair]);
      if (meetsThreshold(analysis)) {
        const isNew = !state.seenTokens[address];
        state.seenTokens[address] = Date.now();
        
        if (isNew && !newTokens.find(t => t.address?.toLowerCase() === address)) {
          newTokens.push(analysis);
        }
      }
    }
    
  } catch (e) {
    console.error(`[ERROR] Scan failed: ${e.message}`);
    return { newTokens: [], updatedTokens: [], error: e.message };
  }
  
  // Output alerts
  for (const token of newTokens) {
    const alert = formatAlert(token, true);
    console.log(alert);
    
    if (webhookUrl) {
      await sendWebhook(webhookUrl, alert);
    }
    
    state.alertCount++;
  }
  
  state.lastScan = Date.now();
  saveState(state);
  
  console.log(`[${timestamp}] Scan complete. New: ${newTokens.length}, Updated: ${updatedTokens.length}`);
  
  return { newTokens, updatedTokens };
}

// ============================================================================
// Utilities
// ============================================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isQuietHours() {
  if (!CONFIG.quietHours) return false;
  const hour = new Date().getHours();
  const { start, end } = CONFIG.quietHours;
  if (start > end) {
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

// ============================================================================
// CLI
// ============================================================================

async function main() {
  const args = process.argv.slice(2);
  const daemon = args.includes('--daemon');
  const webhookIdx = args.indexOf('--webhook');
  const webhookUrl = webhookIdx !== -1 ? args[webhookIdx + 1] : null;
  
  console.log('╔════════════════════════════════════════╗');
  console.log('║  Base Token Surveillance Bot v1.0.0    ║');
  console.log('║  by @lexispawn                         ║');
  console.log('╠════════════════════════════════════════╣');
  console.log(`║  Chain: ${CONFIG.chainId.padEnd(29)}║`);
  console.log(`║  Min Liquidity: $${(CONFIG.minLiquidity/1000).toFixed(0)}K${' '.repeat(18)}║`);
  console.log(`║  Mode: ${(daemon ? 'Daemon' : 'Single Scan').padEnd(30)}║`);
  console.log('╚════════════════════════════════════════╝');
  
  const state = loadState();
  console.log(`[INFO] Loaded state: ${Object.keys(state.seenTokens).length} tokens tracked, ${state.alertCount} total alerts`);
  
  if (daemon) {
    console.log(`[INFO] Starting daemon mode (poll every ${CONFIG.pollIntervalMs/1000}s)`);
    
    while (true) {
      if (!isQuietHours()) {
        await scan(state, webhookUrl);
      } else {
        console.log('[INFO] Quiet hours active, skipping scan');
      }
      await sleep(CONFIG.pollIntervalMs);
    }
  } else {
    await scan(state, webhookUrl);
  }
}

// Handle graceful shutdown
process.on('SIGINT', () => {
  console.log('\n[INFO] Shutting down...');
  process.exit(0);
});

main().catch(e => {
  console.error('[FATAL]', e);
  process.exit(1);
});
