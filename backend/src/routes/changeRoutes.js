import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { readChanges } from '../services/changeFeedService.js';

/** GET /api/changes?since=&until=&limit= -- the owner always comes from the access token. */
export function createChangeRouter(authConfig) {
  const router = Router();
  router.get('/', requireAuth({ secret: authConfig.jwtAccessSecret }), async (req, res, next) => {
    try {
      res.status(200).json(await readChanges(req.user.id, req.query));
    } catch (err) {
      next(err);
    }
  });
  return router;
}
