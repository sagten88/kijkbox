// Voortgang en favorieten bewaren als de provider een film of serie opnieuw nummert.
//
// Bij het verversen van een bron verdwijnen titels die de provider niet meer noemt, en daarmee (via
// ON DELETE CASCADE) ook de voortgang en favorieten erop. Maar soms is een titel niet weg: de provider
// gaf hem alleen een nieuw nummer (gezien bij een andere schrijfwijze van de groep, "┃NL┃" werd "NL┃").
// Daarom wordt vóór het verwijderen op titel bewaard wat erop stond: een film op titel en jaar, een
// aflevering op serie, seizoen en nummer. Daarna gaat het naar de nieuwe versie van dezelfde titel,
// bij voorkeur in dezelfde taal. Afleveringen haalt Kijkbox pas op als iemand een serie opent; voor een
// serie met bewaarde voortgang gebeurt dat meteen, zodat hij gewoon in "Verder kijken" blijft staan.

import { db } from './db.js';

// Zo lang blijft bewaard wat (nog) geen nieuwe versie heeft. Daarna is de titel echt weg.
const KEEP_MS = 30 * 86400 * 1000;

/** Bewaart voortgang en favorieten van items die zo verwijderd worden (bron sourceId, niet generatie keep). */
export function rescueBeforeDelete(sourceId, keep, now = Date.now()) {
  const params = { src: sourceId, gen: keep, now };
  const goneMovie = `i.source_id = :src AND i.generation NOT IN (:gen, 0)`;
  // Afleveringen hebben generatie 0; ze gaan mee als hun serie verdwijnt.
  const goneEpisode = `s.source_id = :src AND s.generation NOT IN (:gen, 0)`;
  db.prepare(`INSERT INTO rescued (user_id, what, type, title_key, year, season, episode, lang_rank, position, duration, watched, updated_at, lost_at)
    SELECT p.user_id, 'progress', i.type, COALESCE(s.title_key, i.title_key), COALESCE(s.year, i.year), i.season, i.episode,
      COALESCE(s.lang_rank, i.lang_rank), p.position, p.duration, p.watched, p.updated_at, :now
    FROM progress p JOIN items i ON i.id = p.item_id LEFT JOIN items s ON s.id = i.parent_id
    WHERE ((i.type = 'movie' AND ${goneMovie}) OR (i.type = 'episode' AND ${goneEpisode}))
      AND COALESCE(s.title_key, i.title_key) <> ''`).run(params);
  db.prepare(`INSERT INTO rescued (user_id, what, type, title_key, year, lang_rank, updated_at, lost_at)
    SELECT f.user_id, 'favorite', i.type, i.title_key, i.year, i.lang_rank, f.created_at, :now
    FROM favorites f JOIN items i ON i.id = f.item_id
    WHERE i.type IN ('movie', 'series') AND ${goneMovie} AND i.title_key <> ''`).run(params);
}

/** De titel om aan te koppelen: zelfde titel (en jaar, als allebei bekend), liefst in dezelfde taal. */
function findTitle(type, titleKey, year, langRank) {
  const rows = db.prepare(`SELECT id, year FROM items WHERE type = ? AND title_key = ?
    ORDER BY lang_rank = ? DESC, lang_rank, sort LIMIT 20`).all(type, titleKey, langRank);
  return rows.find((r) => !year || !r.year || r.year === year) ?? null;
}

/**
 * Koppelt bewaarde voortgang en favorieten aan de nieuwe versie van hun titel. Geeft de series terug
 * waarvan de afleveringen nog opgehaald moeten worden; roep het daarna nog eens aan.
 */
export function reattachRescued(now = Date.now()) {
  db.prepare('DELETE FROM rescued WHERE lost_at < ?').run(now - KEEP_MS);
  const rows = db.prepare('SELECT rowid, * FROM rescued').all();
  if (!rows.length) return [];
  const addFav = db.prepare('INSERT OR IGNORE INTO favorites (user_id, item_id, created_at) VALUES (?, ?, ?)');
  // Staat er op de nieuwe versie al iets nieuwers, dan blijft dat staan.
  const addProgress = db.prepare(`INSERT INTO progress (user_id, item_id, position, duration, updated_at, watched) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id, item_id) DO UPDATE SET position = excluded.position, duration = excluded.duration,
      updated_at = excluded.updated_at, watched = excluded.watched WHERE excluded.updated_at > progress.updated_at`);
  const findEpisode = db.prepare(`SELECT id FROM items WHERE parent_id = ? AND season IS ? AND episode IS ? ORDER BY sort LIMIT 1`);
  const hasEpisodes = db.prepare('SELECT 1 FROM items WHERE parent_id = ? LIMIT 1');
  const done = db.prepare('DELETE FROM rescued WHERE rowid = ?');
  const toLoad = new Map();
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const title = findTitle(r.type === 'episode' ? 'series' : r.type, r.title_key, r.year, r.lang_rank);
      if (!title) continue;
      if (r.what === 'favorite') {
        addFav.run(r.user_id, title.id, r.updated_at);
      } else if (r.type === 'movie') {
        addProgress.run(r.user_id, title.id, r.position, r.duration, r.updated_at, r.watched);
      } else {
        const episode = findEpisode.get(title.id, r.season, r.episode);
        if (!episode) {
          if (!hasEpisodes.get(title.id)) toLoad.set(title.id, title.id);
          continue;
        }
        addProgress.run(r.user_id, episode.id, r.position, r.duration, r.updated_at, r.watched);
      }
      done.run(r.rowid);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return [...toLoad.values()];
}
