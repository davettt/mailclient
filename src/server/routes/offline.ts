import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { backupStatus } from '../services/backups';
import { resolveHeld } from '../services/mailStore';
import { offlineService } from '../services/offline';

const router = Router();
const status = () => ({ ...offlineService.status(), backups: backupStatus() });

router.get('/', (_req: Request, res: Response) => {
  res.json(status());
});

router.put('/', (req: Request, res: Response) => {
  const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'enabled must be true or false' });
    return;
  }
  offlineService.setEnabled(parsed.data.enabled);
  res.json(status());
});

router.post('/held/:folderId', (req: Request, res: Response) => {
  const parsed = z.object({ action: z.enum(['keep', 'remove']) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'action must be keep or remove' });
    return;
  }
  res.json({ count: resolveHeld(req.params.folderId, parsed.data.action) });
});

export default router;
