import { Router } from 'express';
import * as cb from '../controllers/callbacksController.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireSupervisor } from '../middleware/auth.js';

// M8 part 3a — supervisor callbacks list and actions. requireAuth is applied in server.js.
const router = Router();
router.use(requireSupervisor);
router.get('/',              asyncHandler(cb.listCallbacks));
router.post('/:id/cancel',   asyncHandler(cb.cancelCallback));
router.post('/:id/release',  asyncHandler(cb.releaseCallback));

export default router;
