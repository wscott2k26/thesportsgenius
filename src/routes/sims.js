// Sim Lab API routes: Monte Carlo game sims, play-by-play viewer data,
// player props projections, and injury reports for upcoming NFL games.
// All payloads carry the Pure v2 disclaimer; verdicts come from the sim
// engine's NO PLAY law and are never softened here.
import { Router } from 'express';
import { getSimList, getGameSim, getPlayByPlay } from '../sim/service.js';
import { warmState } from '../sim/warmstate.js';
import { DISCLAIMER } from '../picks.js';

export const router = Router();

// `warming` is stamped live at response time (not read from the cached
// payload, which records the state at generation time and would keep
// claiming "warming" for up to 30 min after the cycle finished).
router.get('/sims', async (req, res) => {
  try {
    const out = await getSimList();
    res.json({ ...out, warming: warmState.warming, disclaimer: DISCLAIMER });
  } catch (e) { res.status(502).json({ error: 'sim list unavailable' }); }
});

router.get('/sims/:eventId', async (req, res) => {
  try {
    const out = await getGameSim(String(req.params.eventId));
    if (!out) return res.status(404).json({ error: 'game not found' });
    if (out.error) return res.status(502).json({ error: out.error, ratingsMeta: out.ratingsMeta });
    res.json({ ...out, warming: warmState.warming, disclaimer: DISCLAIMER });
  } catch (e) { res.status(502).json({ error: 'game sim unavailable' }); }
});

router.get('/sims/:eventId/playbyplay', async (req, res) => {
  try {
    const out = await getPlayByPlay(String(req.params.eventId));
    if (!out) return res.status(404).json({ error: 'game not found' });
    res.json({ ...out, disclaimer: DISCLAIMER });
  } catch (e) { res.status(502).json({ error: 'play-by-play unavailable' }); }
});
