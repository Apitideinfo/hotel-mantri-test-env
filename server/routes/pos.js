/**
 * HOTEL MANTRI — POS Backend Routes
 *
 * Protected POS administrative routes requiring authenticated hotel access
 * and strict Super Admin verification for destructive operations.
 */

import express from 'express';
import { supabaseServiceRole } from '../supabaseClient.js';
import { requireHotelAccess as checkAuth, requireSuperAdmin } from '../middleware/auth.js';

const router = express.Router();

const POS_TEST_TABLES = [
  'pos_kot_items',
  'pos_kots',
  'pos_payments',
  'pos_bills',
  'pos_order_items',
  'pos_orders',
  'pos_tables',
  'pos_areas',
  'pos_menu_items',
  'pos_menu_categories',
];

/**
 * POST /api/pos/remove-test-data
 * Super Admin ONLY: removes records marked is_test_data = true for the authorized hotel.
 * Requires explicit confirmation phrase and records an immutable audit log entry.
 */
router.post('/remove-test-data', checkAuth, requireSuperAdmin, async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    const confirmation = String(req.body?.confirmation || '').trim();
    if (confirmation !== 'REMOVE POS TEST DATA') {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CONFIRMATION',
        message: 'Explicit confirmation phrase "REMOVE POS TEST DATA" is required.',
      });
    }

    const deleted = {};
    for (const tbl of POS_TEST_TABLES) {
      const { count, error } = await supabaseServiceRole
        .from(tbl)
        .delete({ count: 'exact' })
        .eq('hotel_id', hotelId)
        .eq('is_test_data', true);
      if (error) throw error;
      deleted[tbl] = count ?? 0;
    }

    const totalDeleted = Object.values(deleted).reduce((acc, n) => acc + (Number(n) || 0), 0);

    try {
      await supabaseServiceRole.from('audit_logs').insert({
        hotel_id: hotelId,
        user_id: req.auth?.userId || req.user?.id || null,
        user_email: req.user?.email || '',
        role: req.userRole || req.auth?.role || 'super_admin',
        module: 'pos',
        action: 'POS_REMOVE_TEST_DATA',
        record_id: String(hotelId || ''),
        severity: 'critical',
        reason: String(req.body?.reason || 'Super Admin POS test data cleanup'),
        metadata: {
          deleted,
          totalDeleted,
          requestId: req.requestId,
          ip: req.ip || req.headers?.['x-forwarded-for'] || '',
        },
      });
    } catch (auditErr) {
      console.warn('[POS /remove-test-data] Audit log insert warning:', auditErr?.message || auditErr);
    }

    return res.json({
      success: true,
      deleted,
      totalDeleted,
    });
  } catch (err) {
    console.error('[API /pos/remove-test-data] Error:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'POS_TEST_CLEANUP_FAILED',
      message: 'Failed to remove POS test data.',
    });
  }
});

export default router;
