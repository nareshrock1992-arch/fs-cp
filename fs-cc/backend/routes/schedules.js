import { Router } from 'express';
import * as sc from '../controllers/schedulesController.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requirePermission, requireSupervisor } from '../middleware/auth.js';

// M4a — business hours and holidays. requireAuth is applied in server.js.
// Read: staff (admin | supervisor). Change: manage_business_hours (admins implicitly).
const router = Router();
const canEdit = requirePermission('manage_business_hours');

router.use(requireSupervisor);
// Fixed paths before /:id.
router.get('/',                         asyncHandler(sc.listSchedules));
router.get('/queue-status',             asyncHandler(sc.queueStatus));
router.get('/phone-status',             asyncHandler(sc.phoneStatus));
router.get('/:id',                      asyncHandler(sc.getSchedule));
router.get('/:id/check',                asyncHandler(sc.checkSchedule));

router.post('/',                        canEdit, asyncHandler(sc.createSchedule));
router.put('/:id',                      canEdit, asyncHandler(sc.updateSchedule));
router.delete('/:id',                   canEdit, asyncHandler(sc.deleteSchedule));
router.post('/:id/closures',            canEdit, asyncHandler(sc.createClosure));
router.put('/:id/closures/:cid',        canEdit, asyncHandler(sc.updateClosure));
router.delete('/:id/closures/:cid',     canEdit, asyncHandler(sc.deleteClosure));

export default router;
