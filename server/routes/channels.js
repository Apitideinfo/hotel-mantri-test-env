import express from 'express';
import { supabaseServiceRole } from '../supabaseClient.js';
import { requireHotelAccess as checkAuth, forbidRoles, requireRoles } from '../middleware/auth.js';
import * as aiosellService from '../services/aiosellService.js';
import { getChannelProviderConfig } from '../services/providerConfig.js';
import { executeInventoryPush, executeRatePush } from './aiosell.js';
import { processAiosellReservation } from '../services/integrations/aiosell/AiosellReservationService.js';
import { parseWebhookPayload } from '../services/integrations/aiosell/AiosellPayloadParser.js';
import { handlePmsEvent, syncRates, syncInventory, reconcileInventory, logSyncSafely } from '../services/channelSyncEngine.js';
import { processPendingRoomAllocations } from '../services/RoomAssignmentService.js';
import { requireCronAuth } from '../middleware/cronAuth.js';
import { cronRateLimiter } from '../middleware/rateLimiter.js';
import * as redisService from '../services/redisService.js';
import { processPendingSyncJobs, getQueueStatus } from '../services/channelSyncQueueService.js';

const router = express.Router();

// Strict RBAC: Channel Manager forbidden for Housekeeping.
// Cron worker (/sync/cron-worker) uses dedicated requireCronAuth.
router.use((req, res, next) => {
  if (req.path.includes('/sync/cron-worker')) {
    return next();
  }
  return checkAuth(req, res, (err) => {
    if (err) return next(err);
    forbidRoles(['housekeeping'])(req, res, next);
  });
});

/**
 * Audit log helper for Channel Manager configuration changes.
 */
async function recordChannelAudit({ req, hotelId, action, recordId, oldValue = null, newValue = null, severity = 'info', metadata = {} }) {
  try {
    await supabaseServiceRole.from('audit_logs').insert({
      hotel_id: hotelId,
      user_id: req.auth?.userId || req.user?.id || null,
      user_email: req.user?.email || '',
      role: req.userRole || req.auth?.role || 'super_admin',
      module: 'channel_manager',
      action,
      record_id: String(recordId || ''),
      old_value: oldValue,
      new_value: newValue,
      severity,
      metadata: {
        ...metadata,
        requestId: req.requestId,
        ip: req.ip || req.headers?.['x-forwarded-for'] || ''
      }
    });
  } catch (auditErr) {
    console.warn('[ChannelManager] Failed to record audit log:', auditErr?.message || auditErr);
  }
}

/**
 * Normalizes channel connection object to provide BOTH snake_case and camelCase
 * properties so neither frontend contracts nor server contracts encounter undefined fields.
 */
function normalizeChannel(c) {
  if (!c) return c;
  return {
    ...c,
    id: c.id,
    hotelId: c.hotel_id,
    hotel_id: c.hotel_id,
    channelType: c.channel_type,
    channel_type: c.channel_type,
    displayName: c.channel_name,
    channel_name: c.channel_name,
    externalChannelId: c.external_channel_id,
    external_channel_id: c.external_channel_id,
    status: c.status,
    connectionStatus: c.connection_status,
    connection_status: c.connection_status,
    isEnabled: c.is_enabled,
    is_enabled: c.is_enabled,
    mappingStatus: c.mapping_status,
    mapping_status: c.mapping_status,
    lastSyncAt: c.last_sync_at,
    last_sync_at: c.last_sync_at,
    lastSuccessfulSyncAt: c.last_successful_sync_at,
    last_successful_sync_at: c.last_successful_sync_at,
    lastError: c.last_error,
    last_error: c.last_error,
    createdAt: c.created_at,
    created_at: c.created_at,
    updatedAt: c.updated_at,
    updated_at: c.updated_at,
  };
}

/**
 * Normalizes channel mapping object to provide BOTH snake_case and camelCase properties.
 */
function normalizeMapping(m) {
  if (!m) return m;
  return {
    ...m,
    id: m.id,
    hotelId: m.hotel_id,
    hotel_id: m.hotel_id,
    channelConnectionId: m.channel_connection_id,
    channel_connection_id: m.channel_connection_id,
    roomCategoryId: m.room_category_id,
    room_category_id: m.room_category_id,
    ratePlanId: m.rate_plan_id,
    rate_plan_id: m.rate_plan_id,
    externalRoomCode: m.external_room_code,
    external_room_code: m.external_room_code,
    externalRoomName: m.external_room_name,
    external_room_name: m.external_room_name,
    externalRatePlanCode: m.external_rate_plan_code,
    external_rate_plan_code: m.external_rate_plan_code,
    externalRatePlanName: m.external_rate_plan_name,
    external_rate_plan_name: m.external_rate_plan_name,
    status: m.status,
    isActive: m.is_active,
    is_active: m.is_active,
    createdAt: m.created_at,
    created_at: m.created_at,
    updatedAt: m.updated_at,
    updated_at: m.updated_at,
  };
}

/**
 * GET /api/channels
 * Returns normalized channels for the current hotel.
 */
router.get('/', checkAuth, async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) {
      return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });
    }

    const { data: channels, error } = await supabaseServiceRole
      .from('channel_connections')
      .select('*')
      .eq('hotel_id', hotelId)
      .order('created_at', { ascending: true });
      
    if (error) throw error;

    const normalized = (channels || []).map(normalizeChannel);

    res.json(normalized);
  } catch (err) {
    console.error('Error fetching channels:', err);
    res.status(500).json({ success: false, code: 'CHANNEL_FETCH_FAILED', message: 'Failed to fetch channels', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/discover
 * Honest response: upstream integration does not support dynamic OTA discovery.
 * Super Admin ONLY.
 */
router.post('/discover', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) {
      return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });
    }

    // Verify hotel configuration exists
    await getChannelProviderConfig(hotelId, req.requestId, req.scopedSupabase);

    res.status(501).json({ 
      success: false, 
      code: 'DISCOVERY_NOT_SUPPORTED',
      message: 'Automatic OTA discovery is not supported for this integration account. Please use Add Channel to connect your distribution channels.',
      discovered: [],
      requestId: req.requestId
    });
  } catch (err) {
    res.status(err.status || 500).json({ 
      success: false, 
      code: err.code || 'DISCOVERY_FAILED', 
      message: err.message || 'Failed to check channel discovery',
      requestId: req.requestId 
    });
  }
});

/**
 * POST /api/channels/test-connection
 * Real server-side connection test for current hotel.
 * Super Admin ONLY.
 */
router.post('/test-connection', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) {
      return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });
    }

    const config = await getChannelProviderConfig(hotelId, req.requestId, req.scopedSupabase);
    const result = await aiosellService.testConnection(config);

    if (result.success) {
      // Authoritatively update channel_settings in DB
      await (req.scopedSupabase || supabaseServiceRole)
        .from('channel_settings')
        .update({
          aiosell_status: 'connected',
          last_tested_at: new Date().toISOString(),
          last_test_result: 'Connected successfully',
          updated_at: new Date().toISOString()
        })
        .eq('hotel_id', hotelId);

      await recordChannelAudit({
        req,
        hotelId,
        action: 'TEST_CONNECTION_SUCCESS',
        recordId: hotelId,
        newValue: { status: 'connected', responseTimeMs: result.responseTimeMs },
        severity: 'info',
        metadata: { hotelId }
      });

      return res.json({
        success: true,
        status: 'connected',
        connected: true,
        provider: 'external_channel_manager',
        hotelId,
        environment: result.environment,
        hotelCode: result.hotelCode,
        partnerId: result.partnerId,
        mappingConfigured: (result.mapping?.rooms?.length > 0) || (result.mapping?.ratePlans?.length > 0),
        mapping: result.mapping,
        latencyMs: result.responseTimeMs,
        responseTimeMs: result.responseTimeMs,
        message: 'Channel integration connection verified successfully',
        requestId: req.requestId
      });
    } else {
      // Authoritatively update channel_settings in DB
      await (req.scopedSupabase || supabaseServiceRole)
        .from('channel_settings')
        .update({
          aiosell_status: 'error',
          last_tested_at: new Date().toISOString(),
          last_test_result: result.error?.message || 'Connection test failed',
          updated_at: new Date().toISOString()
        })
        .eq('hotel_id', hotelId);

      const errorCode = result.error?.errorCode || result.error?.code || 'CONNECTION_TEST_FAILED';
      return res.status(result.status || 502).json({
        success: false,
        status: 'error',
        connected: false,
        provider: 'external_channel_manager',
        code: errorCode,
        errorCode,
        message: result.error?.message || 'Channel integration test failed',
        details: result.diagnostic,
        requestId: req.requestId
      });
    }
  } catch (err) {
    res.status(err.status || 500).json({
      success: false,
      code: err.code || 'CONNECTION_TEST_ERROR',
      message: err.message || 'Failed to execute connection test',
      requestId: req.requestId
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// EXTRANET CODES REGISTRY (Super Admin Centralized Management)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/channels/extranet-codes
 * Retrieve extranet codes across all hotels (for Super Admin) or filtered by hotel.
 */
router.get('/extranet-codes', checkAuth, async (req, res) => {
  try {
    const isSuper = req.auth?.isSuperAdmin || req.userRole === 'super_admin';
    const hotelIdParam = req.query.hotelId || req.query.hotel_id;
    const otaTypeParam = req.query.otaType || req.query.ota_type;
    const statusParam = req.query.status;
    const searchParam = (req.query.search || '').trim().toLowerCase();

    // If not super admin, strictly enforce tenant hotel boundary
    const targetHotelId = isSuper ? (hotelIdParam || null) : (req.hotelId || req.auth?.hotelId);

    // Attempt querying hotel_extranet_codes table
    let query = supabaseServiceRole
      .from('hotel_extranet_codes')
      .select('*, hotels!inner(id, hotel_name, property_code, city, state)')
      .order('created_at', { ascending: false });

    if (targetHotelId) {
      query = query.eq('hotel_id', targetHotelId);
    }
    if (otaTypeParam) {
      query = query.eq('ota_type', otaTypeParam);
    }
    if (statusParam === 'active') {
      query = query.eq('is_active', true);
    } else if (statusParam === 'inactive') {
      query = query.eq('is_active', false);
    }

    const { data: rows, error } = await query;

    let results = [];

    if (!error && rows) {
      results = rows.map((r) => ({
        id: r.id,
        hotelId: r.hotel_id,
        hotel_id: r.hotel_id,
        hotelName: r.hotels?.hotel_name || '',
        hotel_name: r.hotels?.hotel_name || '',
        hotelPropertyCode: r.hotels?.property_code || '',
        hotel_property_code: r.hotels?.property_code || '',
        city: r.hotels?.city || '',
        state: r.hotels?.state || '',
        channelId: r.channel_id,
        channel_id: r.channel_id,
        otaType: r.ota_type,
        ota_type: r.ota_type,
        otaName: r.ota_name,
        ota_name: r.ota_name,
        extranetPropertyCode: r.extranet_property_code,
        extranet_property_code: r.extranet_property_code,
        otaPropertyName: r.ota_property_name || '',
        ota_property_name: r.ota_property_name || '',
        notes: r.notes || '',
        isActive: r.is_active !== false,
        is_active: r.is_active !== false,
        createdAt: r.created_at,
        created_at: r.created_at,
        updatedAt: r.updated_at,
        updated_at: r.updated_at
      }));
    } else if (error && (error.code === 'PGRST205' || error.code === '42P01')) {
      // Table not yet in PostgREST schema cache: fallback to channel_connections
      let fallbackQuery = supabaseServiceRole
        .from('channel_connections')
        .select('*')
        .not('external_channel_id', 'is', null);

      if (targetHotelId) {
        fallbackQuery = fallbackQuery.eq('hotel_id', targetHotelId);
      }
      if (otaTypeParam) {
        fallbackQuery = fallbackQuery.eq('channel_type', otaTypeParam);
      }

      const { data: fallbackRows } = await fallbackQuery;
      if (fallbackRows && fallbackRows.length > 0) {
        const hotelIds = [...new Set(fallbackRows.map(r => r.hotel_id).filter(Boolean))];
        let hotelMap = new Map();
        if (hotelIds.length > 0) {
          const { data: hotelRecords } = await supabaseServiceRole
            .from('hotels')
            .select('id, hotel_name, property_code, city, state')
            .in('id', hotelIds);
          if (hotelRecords) {
            hotelRecords.forEach(h => hotelMap.set(h.id, h));
          }
        }

        results = fallbackRows.map((r) => {
          const h = hotelMap.get(r.hotel_id) || {};
          return {
            id: r.id,
            hotelId: r.hotel_id,
            hotel_id: r.hotel_id,
            hotelName: h.hotel_name || '',
            hotel_name: h.hotel_name || '',
            hotelPropertyCode: h.property_code || '',
            hotel_property_code: h.property_code || '',
            city: h.city || '',
            state: h.state || '',
            channelId: r.id,
            channel_id: r.id,
            otaType: r.channel_type,
            ota_type: r.channel_type,
            otaName: r.channel_name || r.channel_type,
            ota_name: r.channel_name || r.channel_type,
            extranetPropertyCode: r.external_channel_id || '',
            extranet_property_code: r.external_channel_id || '',
            otaPropertyName: '',
            ota_property_name: '',
            notes: '',
            isActive: r.is_enabled !== false,
            is_active: r.is_enabled !== false,
            createdAt: r.created_at,
            created_at: r.created_at,
            updatedAt: r.updated_at,
            updated_at: r.updated_at
          };
        });
      }
    } else if (error) {
      throw error;
    }

    // Apply client search filter if provided
    if (searchParam) {
      results = results.filter((item) =>
        item.hotelName.toLowerCase().includes(searchParam) ||
        item.hotelPropertyCode.toLowerCase().includes(searchParam) ||
        item.otaName.toLowerCase().includes(searchParam) ||
        item.extranetPropertyCode.toLowerCase().includes(searchParam) ||
        (item.otaPropertyName || '').toLowerCase().includes(searchParam)
      );
    }

    res.json({
      success: true,
      codes: results,
      total: results.length,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[ExtranetCodes] Error fetching extranet codes:', err);
    res.status(500).json({
      success: false,
      code: 'EXTRANET_CODES_FETCH_FAILED',
      message: err.message || 'Failed to fetch extranet codes',
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/extranet-codes
 * Super Admin adds a new extranet code for an OTA and hotel.
 * Validates required fields, trims whitespace, preserves leading zeros, and prevents duplicates.
 */
router.post('/extranet-codes', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const {
      hotelId,
      hotel_id,
      otaType,
      ota_type,
      otaName,
      ota_name,
      extranetPropertyCode,
      extranet_property_code,
      otaPropertyName,
      ota_property_name,
      notes,
      isActive,
      is_active
    } = req.body;

    const targetHotelId = (hotelId || hotel_id || '').trim();
    const targetOtaType = (otaType || ota_type || '').trim().toLowerCase();
    const targetOtaName = (otaName || ota_name || targetOtaType || '').trim();
    const targetCode = String(extranetPropertyCode ?? extranet_property_code ?? '').trim();
    const targetPropertyName = (otaPropertyName ?? ota_property_name ?? '').trim() || null;
    const targetNotes = (notes ?? '').trim() || null;
    const activeState = isActive !== undefined ? Boolean(isActive) : is_active !== undefined ? Boolean(is_active) : true;

    if (!targetHotelId) {
      return res.status(400).json({ success: false, code: 'HOTEL_REQUIRED', message: 'Hotel selection is required.' });
    }
    if (!targetOtaType) {
      return res.status(400).json({ success: false, code: 'OTA_TYPE_REQUIRED', message: 'OTA channel type is required.' });
    }
    if (!targetCode) {
      return res.status(400).json({ success: false, code: 'EXTRANET_CODE_REQUIRED', message: 'Extranet Property ID / Code is required.' });
    }

    // Verify hotel exists
    const { data: hotelRecord, error: hotelErr } = await supabaseServiceRole
      .from('hotels')
      .select('id, hotel_name, property_code')
      .eq('id', targetHotelId)
      .maybeSingle();

    if (hotelErr || !hotelRecord) {
      return res.status(404).json({ success: false, code: 'HOTEL_NOT_FOUND', message: 'Selected hotel does not exist.' });
    }

    // Check for existing duplicate record for this hotel and OTA
    let existingDuplicate = null;
    const { data: dupExt, error: dupExtErr } = await supabaseServiceRole
      .from('hotel_extranet_codes')
      .select('id, extranet_property_code')
      .eq('hotel_id', targetHotelId)
      .eq('ota_type', targetOtaType)
      .maybeSingle();

    if (dupExt) {
      existingDuplicate = dupExt;
    } else if (dupExtErr && (dupExtErr.code === 'PGRST205' || dupExtErr.code === '42P01')) {
      const { data: dupConn } = await supabaseServiceRole
        .from('channel_connections')
        .select('id, external_channel_id')
        .eq('hotel_id', targetHotelId)
        .eq('channel_type', targetOtaType)
        .not('external_channel_id', 'is', null)
        .maybeSingle();
      if (dupConn && dupConn.external_channel_id) {
        existingDuplicate = { id: dupConn.id, extranet_property_code: dupConn.external_channel_id };
      }
    }

    if (existingDuplicate) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_EXTRANET_CODE',
        message: `An extranet code for ${hotelRecord.hotel_name} and this OTA already exists (${existingDuplicate.extranet_property_code}). Please edit the existing record.`
      });
    }

    // Check if matching channel_connections row exists to link channel_id
    const { data: existingConn } = await supabaseServiceRole
      .from('channel_connections')
      .select('id')
      .eq('hotel_id', targetHotelId)
      .eq('channel_type', targetOtaType)
      .maybeSingle();

    const insertPayload = {
      hotel_id: targetHotelId,
      channel_id: existingConn?.id || null,
      ota_type: targetOtaType,
      ota_name: targetOtaName,
      extranet_property_code: targetCode,
      ota_property_name: targetPropertyName,
      notes: targetNotes,
      is_active: activeState,
      created_by: req.user?.id || null,
      updated_by: req.user?.id || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    let created = null;

    const { data: createdRow, error: insertErr } = await supabaseServiceRole
      .from('hotel_extranet_codes')
      .insert(insertPayload)
      .select()
      .single();

    if (insertErr) {
      if (insertErr.code === 'PGRST205' || insertErr.code === '42P01') {
        // Fallback: upsert channel_connections
        console.warn('[ExtranetCodes] hotel_extranet_codes table not found in schema cache. Storing in channel_connections fallback.');
        if (existingConn?.id) {
          const { data: updatedConn } = await supabaseServiceRole
            .from('channel_connections')
            .update({
              external_channel_id: targetCode,
              channel_name: targetOtaName,
              is_enabled: activeState,
              updated_at: new Date().toISOString()
            })
            .eq('id', existingConn.id)
            .select()
            .single();

          created = {
            id: updatedConn.id,
            hotel_id: targetHotelId,
            channel_id: updatedConn.id,
            ota_type: targetOtaType,
            ota_name: targetOtaName,
            extranet_property_code: targetCode,
            ota_property_name: targetPropertyName,
            notes: targetNotes,
            is_active: activeState,
            created_at: updatedConn.created_at || new Date().toISOString(),
            updated_at: updatedConn.updated_at || new Date().toISOString()
          };
        } else {
          const { data: newConn, error: connErr } = await supabaseServiceRole
            .from('channel_connections')
            .insert({
              hotel_id: targetHotelId,
              channel_type: targetOtaType,
              channel_name: targetOtaName,
              external_channel_id: targetCode,
              is_enabled: activeState,
              status: 'active',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .select()
            .single();

          if (connErr) throw connErr;
          created = {
            id: newConn.id,
            hotel_id: targetHotelId,
            channel_id: newConn.id,
            ota_type: targetOtaType,
            ota_name: targetOtaName,
            extranet_property_code: targetCode,
            ota_property_name: targetPropertyName,
            notes: targetNotes,
            is_active: activeState,
            created_at: newConn.created_at,
            updated_at: newConn.updated_at
          };
        }
      } else {
        throw insertErr;
      }
    } else {
      created = createdRow;

      // Synchronize to channel_connections.external_channel_id if connection exists
      if (existingConn?.id) {
        await supabaseServiceRole
          .from('channel_connections')
          .update({
            external_channel_id: targetCode,
            updated_at: new Date().toISOString()
          })
          .eq('id', existingConn.id);
      }
    }

    await recordChannelAudit({
      req,
      hotelId: targetHotelId,
      action: 'ADD_EXTRANET_CODE',
      recordId: created.id,
      newValue: {
        otaType: targetOtaType,
        otaName: targetOtaName,
        code: targetCode,
        hotelName: hotelRecord.hotel_name
      },
      severity: 'info'
    });

    res.status(201).json({
      success: true,
      code: {
        id: created.id,
        hotelId: created.hotel_id,
        hotel_id: created.hotel_id,
        hotelName: hotelRecord.hotel_name,
        hotel_name: hotelRecord.hotel_name,
        hotelPropertyCode: hotelRecord.property_code,
        hotel_property_code: hotelRecord.property_code,
        channelId: created.channel_id,
        channel_id: created.channel_id,
        otaType: created.ota_type,
        ota_type: created.ota_type,
        otaName: created.ota_name,
        ota_name: created.ota_name,
        extranetPropertyCode: created.extranet_property_code,
        extranet_property_code: created.extranet_property_code,
        otaPropertyName: created.ota_property_name,
        ota_property_name: created.ota_property_name,
        notes: created.notes,
        isActive: created.is_active,
        is_active: created.is_active,
        createdAt: created.created_at,
        updatedAt: created.updated_at
      },
      message: 'Extranet code saved successfully.',
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[ExtranetCodes] Error creating extranet code:', err);
    res.status(500).json({
      success: false,
      code: 'EXTRANET_CODE_SAVE_FAILED',
      message: err.message || 'Failed to save extranet code',
      requestId: req.requestId
    });
  }
});

/**
 * PUT /api/channels/extranet-codes/:id
 * Super Admin updates an existing extranet code record.
 */
router.put('/extranet-codes/:id', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      extranetPropertyCode,
      extranet_property_code,
      otaPropertyName,
      ota_property_name,
      notes,
      isActive,
      is_active
    } = req.body;

    let existing = null;
    let isFallback = false;

    const { data: extRow, error: findErr } = await supabaseServiceRole
      .from('hotel_extranet_codes')
      .select('*, hotels(id, hotel_name, property_code)')
      .eq('id', id)
      .maybeSingle();

    if (findErr && (findErr.code === 'PGRST205' || findErr.code === '42P01')) {
      isFallback = true;
      const { data: connRow } = await supabaseServiceRole
        .from('channel_connections')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (!connRow) {
        return res.status(404).json({ success: false, code: 'RECORD_NOT_FOUND', message: 'Extranet code record not found.' });
      }

      let hotelInfo = null;
      if (connRow.hotel_id) {
        const { data: hRec } = await supabaseServiceRole
          .from('hotels')
          .select('id, hotel_name, property_code')
          .eq('id', connRow.hotel_id)
          .maybeSingle();
        hotelInfo = hRec;
      }

      existing = {
        id: connRow.id,
        hotel_id: connRow.hotel_id,
        channel_id: connRow.id,
        ota_type: connRow.channel_type,
        ota_name: connRow.channel_name || connRow.channel_type,
        extranet_property_code: connRow.external_channel_id,
        is_active: connRow.is_enabled !== false,
        hotels: hotelInfo,
        created_at: connRow.created_at,
        updated_at: connRow.updated_at
      };
    } else if (findErr || !extRow) {
      return res.status(404).json({ success: false, code: 'RECORD_NOT_FOUND', message: 'Extranet code record not found.' });
    } else {
      existing = extRow;
    }

    const updates = {
      updated_at: new Date().toISOString(),
      updated_by: req.user?.id || null
    };

    if (extranetPropertyCode !== undefined || extranet_property_code !== undefined) {
      const codeVal = String(extranetPropertyCode ?? extranet_property_code ?? '').trim();
      if (!codeVal) {
        return res.status(400).json({ success: false, code: 'EXTRANET_CODE_EMPTY', message: 'Extranet code cannot be empty.' });
      }
      updates.extranet_property_code = codeVal;
    }

    if (otaPropertyName !== undefined || ota_property_name !== undefined) {
      updates.ota_property_name = (otaPropertyName ?? ota_property_name ?? '').trim() || null;
    }

    if (notes !== undefined) {
      updates.notes = (notes ?? '').trim() || null;
    }

    if (isActive !== undefined) {
      updates.is_active = Boolean(isActive);
    } else if (is_active !== undefined) {
      updates.is_active = Boolean(is_active);
    }

    let updated = null;

    if (isFallback) {
      const connUpdates = { updated_at: new Date().toISOString() };
      if (updates.extranet_property_code !== undefined) connUpdates.external_channel_id = updates.extranet_property_code;
      if (updates.is_active !== undefined) connUpdates.is_enabled = updates.is_active;

      const { data: updConn, error: updConnErr } = await supabaseServiceRole
        .from('channel_connections')
        .update(connUpdates)
        .eq('id', id)
        .select()
        .single();

      if (updConnErr) throw updConnErr;

      updated = {
        id: updConn.id,
        hotel_id: updConn.hotel_id,
        channel_id: updConn.id,
        ota_type: updConn.channel_type,
        ota_name: updConn.channel_name || updConn.channel_type,
        extranet_property_code: updConn.external_channel_id,
        ota_property_name: updates.ota_property_name || '',
        notes: updates.notes || '',
        is_active: updConn.is_enabled !== false,
        created_at: updConn.created_at,
        updated_at: updConn.updated_at
      };
    } else {
      const { data: updatedRow, error: updateErr } = await supabaseServiceRole
        .from('hotel_extranet_codes')
        .update(updates)
        .eq('id', id)
        .select()
        .single();

      if (updateErr) throw updateErr;
      updated = updatedRow;

      // Synchronize to channel_connections if code or active status changed
      if (existing.hotel_id && existing.ota_type && updates.extranet_property_code !== undefined) {
        await supabaseServiceRole
          .from('channel_connections')
          .update({
            external_channel_id: updates.extranet_property_code,
            updated_at: new Date().toISOString()
          })
          .eq('hotel_id', existing.hotel_id)
          .eq('channel_type', existing.ota_type);
      }
    }

    await recordChannelAudit({
      req,
      hotelId: existing.hotel_id,
      action: 'UPDATE_EXTRANET_CODE',
      recordId: id,
      oldValue: {
        code: existing.extranet_property_code,
        isActive: existing.is_active
      },
      newValue: updates,
      severity: 'info'
    });

    res.json({
      success: true,
      code: {
        id: updated.id,
        hotelId: updated.hotel_id,
        hotel_id: updated.hotel_id,
        hotelName: existing.hotels?.hotel_name || '',
        hotel_name: existing.hotels?.hotel_name || '',
        hotelPropertyCode: existing.hotels?.property_code || '',
        hotel_property_code: existing.hotels?.property_code || '',
        channelId: updated.channel_id,
        channel_id: updated.channel_id,
        otaType: updated.ota_type,
        ota_type: updated.ota_type,
        otaName: updated.ota_name,
        ota_name: updated.ota_name,
        extranetPropertyCode: updated.extranet_property_code,
        extranet_property_code: updated.extranet_property_code,
        otaPropertyName: updated.ota_property_name,
        ota_property_name: updated.ota_property_name,
        notes: updated.notes,
        isActive: updated.is_active,
        is_active: updated.is_active,
        createdAt: updated.created_at,
        updatedAt: updated.updated_at
      },
      message: 'Extranet code updated successfully.',
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[ExtranetCodes] Error updating extranet code:', err);
    res.status(500).json({
      success: false,
      code: 'EXTRANET_CODE_UPDATE_FAILED',
      message: err.message || 'Failed to update extranet code',
      requestId: req.requestId
    });
  }
});

/**
 * DELETE /api/channels/extranet-codes/:id
 * Super Admin deletes an extranet code record.
 */
router.delete('/extranet-codes/:id', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const { id } = req.params;

    let existing = null;
    let isFallback = false;

    const { data: extRow, error: findErr } = await supabaseServiceRole
      .from('hotel_extranet_codes')
      .select('*, hotels(id, hotel_name)')
      .eq('id', id)
      .maybeSingle();

    if (findErr && (findErr.code === 'PGRST205' || findErr.code === '42P01')) {
      isFallback = true;
      const { data: connRow } = await supabaseServiceRole
        .from('channel_connections')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (!connRow) {
        return res.status(404).json({ success: false, code: 'RECORD_NOT_FOUND', message: 'Extranet code record not found.' });
      }

      let hotelInfo = null;
      if (connRow.hotel_id) {
        const { data: hRec } = await supabaseServiceRole
          .from('hotels')
          .select('id, hotel_name')
          .eq('id', connRow.hotel_id)
          .maybeSingle();
        hotelInfo = hRec;
      }

      existing = {
        id: connRow.id,
        hotel_id: connRow.hotel_id,
        ota_type: connRow.channel_type,
        extranet_property_code: connRow.external_channel_id,
        hotels: hotelInfo
      };
    } else if (findErr || !extRow) {
      return res.status(404).json({ success: false, code: 'RECORD_NOT_FOUND', message: 'Extranet code record not found.' });
    } else {
      existing = extRow;
    }

    if (isFallback) {
      await supabaseServiceRole
        .from('channel_connections')
        .update({
          external_channel_id: null,
          updated_at: new Date().toISOString()
        })
        .eq('id', id);
    } else {
      const { error: delErr } = await supabaseServiceRole
        .from('hotel_extranet_codes')
        .delete()
        .eq('id', id);

      if (delErr) throw delErr;

      // Clear external_channel_id on channel_connections if matching
      if (existing.hotel_id && existing.ota_type) {
        await supabaseServiceRole
          .from('channel_connections')
          .update({
            external_channel_id: null,
            updated_at: new Date().toISOString()
          })
          .eq('hotel_id', existing.hotel_id)
          .eq('channel_type', existing.ota_type);
      }
    }

    await recordChannelAudit({
      req,
      hotelId: existing.hotel_id,
      action: 'DELETE_EXTRANET_CODE',
      recordId: id,
      oldValue: {
        code: existing.extranet_property_code,
        otaType: existing.ota_type,
        hotelName: existing.hotels?.hotel_name
      },
      severity: 'warn'
    });

    res.json({
      success: true,
      message: 'Extranet code deleted successfully.',
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[ExtranetCodes] Error deleting extranet code:', err);
    res.status(500).json({
      success: false,
      code: 'EXTRANET_CODE_DELETE_FAILED',
      message: err.message || 'Failed to delete extranet code',
      requestId: req.requestId
    });
  }
});

/**
 * GET /api/channels/settings
 * Retrieve OTA configuration settings for the current hotel.
 * Passwords and API secrets are never returned.
 */
router.get('/settings', checkAuth, async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data: settings, error } = await supabaseServiceRole
      .from('channel_settings')
      .select('*')
      .eq('hotel_id', hotelId)
      .maybeSingle();

    if (error) throw error;

    // hotelCode MUST strictly come from channel_settings.aiosell_hotel_code
    // NEVER fall back to hotels.property_code (which is an internal PMS code, not an Aiosell code)
    const hotelCode = (settings?.aiosell_hotel_code && String(settings.aiosell_hotel_code).trim()) || '';
    const partnerId = settings?.aiosell_partner_id || process.env.AIOSELL_PARTNER_ID || 'hotel-mantri-pms';
    const environment = settings?.aiosell_environment || process.env.AIOSELL_ENVIRONMENT || 'production';
    const status = settings?.status || settings?.aiosell_status || 'disconnected';

    // Masked credential info
    const isConfigured = Boolean(hotelCode && (process.env.AIOSELL_PASSWORD || settings?.api_key_secret_name));

    res.json({
      success: true,
      settings: {
        id: settings?.id,
        hotelId,
        hotelCode,
        partnerId,
        environment,
        status,
        lastTestedAt: settings?.last_tested_at,
        lastTestResult: settings?.last_test_result,
        apiBaseUrl: settings?.api_base_url || '',
        isConfigured,
        hasCredentials: isConfigured,
        credentialMasked: isConfigured ? '••••••••' : ''
      },
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error fetching channel settings:', err);
    res.status(500).json({ success: false, code: 'SETTINGS_FETCH_FAILED', message: 'Failed to retrieve channel settings.', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/settings
 * Super Admin saves OTA configuration parameters (property code, partner ID, environment).
 * Super Admin ONLY.
 */
router.post('/settings', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = req.body?.hotelId || req.body?.hotel_id || req.headers['x-hotel-id'] || req.query.hotelId || req.hotelId || req.auth?.hotelId;
    const { hotelCode, partnerId, environment, apiBaseUrl, channel_manager_enabled, channelManagerEnabled } = req.body;
    const enabledFlag = typeof channel_manager_enabled === 'boolean'
      ? channel_manager_enabled
      : (typeof channelManagerEnabled === 'boolean' ? channelManagerEnabled : undefined);
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    // Fetch existing settings
    const { data: existing } = await supabaseServiceRole
      .from('channel_settings')
      .select('*')
      .eq('hotel_id', hotelId)
      .maybeSingle();

    const cleanHotelCode = hotelCode !== undefined ? (hotelCode ? String(hotelCode).trim() : null) : existing?.aiosell_hotel_code;
    const cleanPartnerId = partnerId !== undefined ? (partnerId ? String(partnerId).trim() : null) : existing?.aiosell_partner_id;

    // Strict multi-tenant isolation: prevent assigning another hotel's external Aiosell code
    if (cleanHotelCode) {
      const { data: conflict } = await supabaseServiceRole
        .from('channel_settings')
        .select('hotel_id')
        .eq('aiosell_hotel_code', cleanHotelCode)
        .neq('hotel_id', hotelId)
        .maybeSingle();

      if (conflict) {
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_HOTEL_CODE',
          message: `The Aiosell hotel code '${cleanHotelCode}' is already linked to another property in Hotel Mantri. Each property must have its own unique external hotel code.`,
          requestId: req.requestId
        });
      }
    }

    const payload = {
      hotel_id: hotelId,
      aiosell_hotel_code: cleanHotelCode,
      aiosell_partner_id: cleanPartnerId,
      aiosell_environment: environment || existing?.aiosell_environment || 'production',
      api_base_url: apiBaseUrl !== undefined ? apiBaseUrl : existing?.api_base_url,
      ...(enabledFlag !== undefined
        ? {
            channel_manager_enabled: enabledFlag,
            status: enabledFlag && cleanHotelCode ? 'connected' : 'disconnected',
          }
        : {}),
      // If hotel code was cleared, set status to disconnected
      ...(cleanHotelCode ? {} : { aiosell_status: 'disconnected', status: 'disconnected', last_test_result: null }),
      updated_at: new Date().toISOString()
    };

    let savedData;
    if (existing?.id) {
      const { data, error } = await supabaseServiceRole
        .from('channel_settings')
        .update(payload)
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      savedData = data;
    } else {
      const { data, error } = await supabaseServiceRole
        .from('channel_settings')
        .insert(payload)
        .select()
        .single();
      if (error) throw error;
      savedData = data;
    }

    // Invalidate cached channel_settings so status/config resolvers immediately see updates
    await redisService.del(redisService.buildTenantCacheKey(hotelId, 'channel_settings')).catch(() => {});

    // NOTE: We do NOT sync hotelCode to hotels.property_code!
    // A hotel's internal property code is completely distinct from the channel manager property code.

    await recordChannelAudit({
      req,
      hotelId,
      action: 'UPDATE_OTA_SETTINGS',
      recordId: savedData.id,
      oldValue: existing ? { hotelCode: existing.aiosell_hotel_code, partnerId: existing.aiosell_partner_id, env: existing.aiosell_environment } : null,
      newValue: { hotelCode: payload.aiosell_hotel_code, partnerId: payload.aiosell_partner_id, env: payload.aiosell_environment },
      severity: 'info',
      metadata: { hotelId }
    });

    res.json({
      success: true,
      message: 'OTA Configuration settings updated successfully.',
      settings: {
        id: savedData.id,
        hotelId,
        hotelCode: savedData.aiosell_hotel_code,
        partnerId: savedData.aiosell_partner_id,
        environment: savedData.aiosell_environment,
        status: savedData.aiosell_status || savedData.status,
        isConfigured: true
      },
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error saving channel settings:', err);
    res.status(500).json({ success: false, code: 'SETTINGS_SAVE_FAILED', message: 'Failed to save channel settings.', requestId: req.requestId });
  }
});

/**
 * GET /api/channels/audit-history
 * Retrieve audit history for OTA configuration changes for this hotel.
 * Super Admin ONLY.
 */
router.get('/audit-history', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const { data: logs, error } = await supabaseServiceRole
      .from('audit_logs')
      .select('id, user_email, role, action, module, record_id, old_value, new_value, severity, metadata, created_at')
      .eq('hotel_id', hotelId)
      .eq('module', 'channel_manager')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) throw error;

    res.json({
      success: true,
      logs: logs || [],
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error fetching channel audit history:', err);
    res.status(500).json({ success: false, code: 'AUDIT_FETCH_FAILED', message: 'Failed to fetch audit log.', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/events/dispatch
 * Real-time event dispatcher for PMS events (rate change, availability change, reservation, etc.)
 * Automatically triggers server-side delta synchronization.
 */
router.post('/events/dispatch', checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId || req.body?.hotelId;
  const eventName = req.body.event || req.body.eventType || req.body.details?.eventType;
  const details = req.body.details || {};
  const startDate = req.body.startDate || details.startDate || details.date;
  const endDate = req.body.endDate || details.endDate || startDate;
  const roomCategoryId = req.body.roomCategoryId || details.roomCategoryId;
  const roomCategoryIds = req.body.roomCategoryIds || details.roomCategoryIds;
  const ratePlanIds = req.body.ratePlanIds || details.ratePlanIds;

  if (!hotelId) {
    return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });
  }
  if (!eventName) {
    return res.status(400).json({ success: false, code: 'EVENT_REQUIRED', message: 'event or eventType is required.', requestId: req.requestId });
  }

  try {
    const result = await handlePmsEvent(hotelId, eventName, {
      startDate,
      endDate,
      roomCategoryId,
      roomCategoryIds,
      ratePlanIds,
      ...details
    });

    res.json({
      success: true,
      event: eventName,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    if (err.code === 'ROOM_MAPPING_REQUIRED' || err.code === 'RATE_VALUES_MISSING' || err.code === 'EMPTY_INVENTORY_UPDATES' || err.status === 422) {
      console.log(`[POST /api/channels/events/dispatch] Event ${eventName} skipped: ${err.message}`);
      return res.json({
        success: true,
        skipped: true,
        event: eventName,
        code: err.code || 'SYNC_SKIPPED',
        message: err.message,
        requestId: req.requestId
      });
    }
    console.error(`[POST /api/channels/events/dispatch] Error handling ${eventName}:`, err);
    res.status(err.status || 500).json({
      success: false,
      event: eventName,
      error: {
        code: err.code || 'EVENT_SYNC_FAILED',
        message: err.message || 'Failed to synchronize event with channel manager'
      },
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/sync/rates
 * Authoritative global or delta rate synchronization.
 * Accessible to Hotel Owner/Admin and Super Admin.
 */
router.post('/sync/rates', checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId;
  const { startDate, endDate, roomCategoryIds, ratePlanIds, channelId, skipVerification } = req.body;

  if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

  const sDate = startDate || new Date().toISOString().split('T')[0];
  const eDate = endDate || sDate;

  try {
    if (sDate > eDate) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_DATE_RANGE',
        message: 'End date must be on or after start date.',
        requestId: req.requestId
      });
    }

    // Verify active room mappings exist before attempting rate push
    const { data: mappedRooms } = await supabaseServiceRole
      .from('channel_rate_mappings')
      .select('id, room_category_id, external_room_code')
      .eq('hotel_id', hotelId)
      .eq('status', 'mapped')
      .not('external_room_code', 'is', null);

    if (!mappedRooms || mappedRooms.length === 0) {
      return res.status(422).json({
        success: false,
        code: 'MAPPINGS_REQUIRED',
        message: 'Active room mappings are required before rates can be pushed to OTA channels. Please contact Super Admin to configure room and rate mappings.',
        requestId: req.requestId
      });
    }

    const result = await syncRates({
      hotelId,
      channelId: channelId || null,
      startDate: sDate,
      endDate: eDate,
      roomCategoryIds: roomCategoryIds || null,
      ratePlanIds: ratePlanIds || null,
      skipVerification: Boolean(skipVerification),
      triggeredBy: 'api_sync_rates'
    });

    const { data: channels } = await supabaseServiceRole
      .from('channel_connections')
      .select('id, channel_name, channel_type, is_enabled')
      .eq('hotel_id', hotelId);

    const perOtaResults = (channels || []).map(c => ({
      channelId: c.id,
      channelName: c.channel_name || c.channel_type,
      channelType: c.channel_type,
      status: !c.is_enabled ? 'skipped' : (result.verified ? 'success' : 'failed'),
      message: !c.is_enabled ? 'Channel is disabled in settings' : (result.message || 'Rates synchronized successfully'),
      durationMs: 0,
      datesCount: 0
    }));

    const succeeded = perOtaResults.filter(r => r.status === 'success').length;
    const failed = perOtaResults.filter(r => r.status === 'failed').length;
    const skipped = perOtaResults.filter(r => r.status === 'skipped').length;

    res.json({
      success: true,
      verified: result.verified,
      message: result.message,
      recordsAttempted: result.recordsAttempted,
      recordsVerified: result.recordsVerified,
      discrepancies: result.discrepancies,
      summary: { total: perOtaResults.length, succeeded, failed, skipped },
      perOtaResults,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[POST /api/channels/sync/rates] Error:', err);
    await logSyncSafely({
      hotelId,
      channelConnectionId: channelId || null,
      logType: 'RATE_PUSH',
      status: 'failure',
      message: err.message || 'Rate synchronization failed',
      errorDetail: err.code || 'RATE_SYNC_FAILED',
      dateRange: `${sDate} to ${eDate}`
    });

    res.status(err.status || 500).json({
      success: false,
      code: err.code || 'RATE_SYNC_FAILED',
      error: {
        code: err.code || 'RATE_SYNC_FAILED',
        message: err.message || 'Rate synchronization failed'
      },
      message: err.message || 'Rate synchronization failed',
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/sync/inventory
 * Authoritative global or delta inventory synchronization.
 * Accessible to Hotel Owner/Admin and Super Admin.
 */
router.post('/sync/inventory', checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId;
  const { startDate, endDate, roomCategoryIds, channelId, skipVerification } = req.body;

  if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

  const sDate = startDate || new Date().toISOString().split('T')[0];
  const eDate = endDate || sDate;

  try {
    if (sDate > eDate) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_DATE_RANGE',
        message: 'End date must be on or after start date.',
        requestId: req.requestId
      });
    }

    // Verify active room mappings exist before attempting inventory push
    const { data: mappedRooms } = await supabaseServiceRole
      .from('channel_rate_mappings')
      .select('id, room_category_id, external_room_code')
      .eq('hotel_id', hotelId)
      .eq('status', 'mapped')
      .not('external_room_code', 'is', null);

    if (!mappedRooms || mappedRooms.length === 0) {
      return res.status(422).json({
        success: false,
        code: 'MAPPINGS_REQUIRED',
        message: 'Active room mappings are required before room availability can be pushed to OTA channels. Please contact Super Admin to configure room mappings.',
        requestId: req.requestId
      });
    }

    const result = await syncInventory({
      hotelId,
      channelId: channelId || null,
      startDate: sDate,
      endDate: eDate,
      roomCategoryIds: roomCategoryIds || null,
      skipVerification: Boolean(skipVerification),
      triggeredBy: 'api_sync_inventory'
    });

    const { data: channels } = await supabaseServiceRole
      .from('channel_connections')
      .select('id, channel_name, channel_type, is_enabled')
      .eq('hotel_id', hotelId);

    const perOtaResults = (channels || []).map(c => ({
      channelId: c.id,
      channelName: c.channel_name || c.channel_type,
      channelType: c.channel_type,
      status: !c.is_enabled ? 'skipped' : (result.verified ? 'success' : 'failed'),
      message: !c.is_enabled ? 'Channel is disabled in settings' : (result.message || 'Inventory synchronized successfully'),
      durationMs: 0,
      datesCount: 0
    }));

    const succeeded = perOtaResults.filter(r => r.status === 'success').length;
    const failed = perOtaResults.filter(r => r.status === 'failed').length;
    const skipped = perOtaResults.filter(r => r.status === 'skipped').length;

    res.json({
      success: true,
      verified: result.verified,
      message: result.message,
      recordsAttempted: result.recordsAttempted,
      recordsVerified: result.recordsVerified,
      discrepancies: result.discrepancies,
      summary: { total: perOtaResults.length, succeeded, failed, skipped },
      perOtaResults,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[POST /api/channels/sync/inventory] Error:', err);
    await logSyncSafely({
      hotelId,
      channelConnectionId: channelId || null,
      logType: 'INVENTORY_PUSH',
      status: 'failure',
      message: err.message || 'Inventory synchronization failed',
      errorDetail: err.code || 'INVENTORY_SYNC_FAILED',
      dateRange: `${sDate} to ${eDate}`
    });

    res.status(err.status || 500).json({
      success: false,
      code: err.code || 'INVENTORY_SYNC_FAILED',
      error: {
        code: err.code || 'INVENTORY_SYNC_FAILED',
        message: err.message || 'Inventory synchronization failed'
      },
      message: err.message || 'Inventory synchronization failed',
      requestId: req.requestId
    });
  }
});

/**
 * GET /api/channels/sync/logs
 * Retrieve real persisted sync logs for current hotel with optional filtering & pagination.
 * Accessible to Hotel Owner/Admin and Super Admin.
 */
router.get('/sync/logs', checkAuth, async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const channelId = req.query.channelId;
    const logType = req.query.logType; // 'RATE_PUSH', 'INVENTORY_PUSH', or 'all'
    const status = req.query.status; // 'success', 'failure', or 'all'

    let query = supabaseServiceRole
      .from('channel_sync_logs')
      .select('*', { count: 'exact' })
      .eq('hotel_id', hotelId)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (channelId && channelId !== 'all') {
      query = query.eq('channel_connection_id', channelId);
    }
    if (logType && logType !== 'all') {
      const sanitizedLogType = String(logType).replace(/[(),.%]/g, '').trim();
      query = query.ilike('log_type', `%${sanitizedLogType}%`);
    }
    if (status && status !== 'all') {
      if (status === 'success') {
        query = query.in('status', ['success', 'VERIFIED', 'PUSHED_NOT_VERIFIED']);
      } else if (status === 'failure' || status === 'error') {
        query = query.in('status', ['failure', 'error', 'failed', 'needs_attention']);
      } else {
        query = query.eq('status', status);
      }
    }

    const { data: logs, count, error } = await query;
    if (error) throw error;

    // Sanitize any potential token/secret strings from error messages
    const sanitizedLogs = (logs || []).map(l => ({
      ...l,
      message: (l.message || '').replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, 'Bearer [REDACTED]').replace(/Basic\s+[A-Za-z0-9=]+/gi, 'Basic [REDACTED]'),
      error_detail: typeof l.error_detail === 'string'
        ? l.error_detail.replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, 'Bearer [REDACTED]').replace(/Basic\s+[A-Za-z0-9=]+/gi, 'Basic [REDACTED]')
        : l.error_detail
    }));

    res.json({
      success: true,
      logs: sanitizedLogs,
      totalCount: count ?? sanitizedLogs.length,
      limit,
      offset,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error fetching sync logs:', err);
    res.status(500).json({ success: false, code: 'SYNC_LOGS_FETCH_FAILED', message: 'Failed to fetch channel sync logs.', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/sync/retry/:logId
 * Server-side authorized, idempotent retry of failed synchronization operation.
 * Accessible to Hotel Owner/Admin and Super Admin.
 */
router.post('/sync/retry/:logId', checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId;
  const { logId } = req.params;
  if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

  const { data: log, error: logErr } = await supabaseServiceRole
    .from('channel_sync_logs')
    .select('*')
    .eq('id', logId)
    .eq('hotel_id', hotelId)
    .maybeSingle();

  if (logErr || !log) {
    return res.status(404).json({ success: false, code: 'SYNC_LOG_NOT_FOUND', message: 'Sync log not found for this hotel.', requestId: req.requestId });
  }

  // Idempotency: prevent concurrent duplicate retries
  if (log.retry_status === 'in_progress') {
    return res.status(409).json({ success: false, code: 'RETRY_ALREADY_IN_PROGRESS', message: 'A retry operation is already in progress for this log.', requestId: req.requestId });
  }

  // Check eligibility: only failed / error logs can be retried
  const statusLower = (log.status || '').toLowerCase();
  const isFailed = statusLower.includes('fail') || statusLower.includes('error') || statusLower.includes('attention');
  if (!isFailed) {
    return res.status(400).json({ success: false, code: 'NOT_ELIGIBLE_FOR_RETRY', message: 'Only failed synchronization operations are eligible for retry.', requestId: req.requestId });
  }

  // Mark in_progress for idempotency
  await supabaseServiceRole
    .from('channel_sync_logs')
    .update({ retry_status: 'in_progress' })
    .eq('id', logId);

  try {
    let startDate = new Date().toISOString().split('T')[0];
    let endDate = startDate;
    if (log.date_range && log.date_range.includes(' to ')) {
      const parts = log.date_range.split(' to ');
      startDate = parts[0].trim();
      endDate = parts[1].trim();
    } else if (log.date_range && log.date_range.includes('–')) {
      const parts = log.date_range.split('–');
      startDate = parts[0].trim();
      endDate = parts[1].trim();
    }

    const isRate = (log.log_type || '').toUpperCase().includes('RATE');
    let retryResult;
    if (isRate) {
      retryResult = await syncRates({
        hotelId,
        channelId: log.channel_connection_id || null,
        startDate,
        endDate,
        roomCategoryIds: log.room_category_id ? [log.room_category_id] : null,
        triggeredBy: `retry_log_${logId}`
      });
    } else {
      retryResult = await syncInventory({
        hotelId,
        channelId: log.channel_connection_id || null,
        startDate,
        endDate,
        roomCategoryIds: log.room_category_id ? [log.room_category_id] : null,
        triggeredBy: `retry_log_${logId}`
      });
    }

    await supabaseServiceRole
      .from('channel_sync_logs')
      .update({
        retry_status: 'retried',
        retry_count: (log.retry_count || 0) + 1
      })
      .eq('id', logId);

    res.json({
      success: true,
      retried: true,
      originalLogId: logId,
      operation: isRate ? 'rate_push' : 'inventory_push',
      result: retryResult,
      requestId: req.requestId
    });
  } catch (err) {
    await supabaseServiceRole
      .from('channel_sync_logs')
      .update({
        retry_status: 'failed',
        retry_count: (log.retry_count || 0) + 1
      })
      .eq('id', logId);

    res.status(err.status || 500).json({
      success: false,
      code: err.code || 'RETRY_FAILED',
      message: err.message || 'Retry operation failed',
      requestId: req.requestId
    });
  }
});

/**
 * GET /api/channels/inventory-restrictions/patch
 * Structured JSON 405 for GET requests
 */
router.get(['/inventory-restrictions/patch', '/invent_restrictions/patch'], (req, res) => {
  const requestId = req.requestId || `HM-PATCH-${Date.now().toString(36).toUpperCase()}`;
  res.status(405).json({
    success: false,
    error: {
      code: 'METHOD_NOT_ALLOWED',
      message: 'GET method is not supported on /inventory-restrictions/patch. Please use POST with updates payload.',
      requestId
    }
  });
});

router.post(['/inventory-restrictions/patch', '/invent_restrictions/patch'], checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId;
  const requestId = req.requestId || `HM-PATCH-${Date.now().toString(36).toUpperCase()}`;
  const rawList = req.body?.updates || req.body?.patches;
  const updates = Array.isArray(rawList) ? rawList : [];
  const { skipSync = false } = req.body || {};
  const dbClient = req.scopedSupabase || supabaseServiceRole;

  if (!hotelId) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'HOTEL_CONTEXT_REQUIRED',
        message: 'Hotel context is required to update inventory/rates.',
        requestId
      }
    });
  }

  // 1. Verify hotel exists in database
  if (req.auth?.hotelId && req.auth.hotelId === hotelId && req.auth.hotel) {
    // Authorized hotel already verified by requireHotelAccess middleware
  } else {
    try {
      const { data: hotelRecord, error: hotelErr } = await dbClient
        .from('hotels')
        .select('id, hotel_name')
        .eq('id', hotelId)
        .maybeSingle();

      if (hotelErr || !hotelRecord) {
        return res.status(404).json({
          success: false,
          error: {
            code: 'HOTEL_NOT_FOUND',
            message: 'The specified hotel property does not exist.',
            requestId
          }
        });
      }
    } catch (hErr) {
      console.error('[inventory-restrictions/patch] Hotel lookup error:', hErr);
    }
  }

  if (updates.length === 0) {
    return res.json({
      success: true,
      updatedCount: 0,
      localUpdate: { success: true, count: 0 },
      externalSync: { success: true, status: 'NOT_NEEDED', message: 'No updates provided.' },
      message: 'No updates provided.',
      requestId
    });
  }

  try {
    const normalizeDateStr = (dStr) => {
      if (!dStr || typeof dStr !== 'string') return '';
      const trimmed = dStr.trim();
      const dmyMatch = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
      if (dmyMatch) {
        return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
      }
      const ymdMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
      if (ymdMatch) {
        return `${ymdMatch[1]}-${ymdMatch[2].padStart(2, '0')}-${ymdMatch[3].padStart(2, '0')}`;
      }
      return trimmed;
    };

    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

    // 2. Strict Payload Validation & Tenant Cross-Hotel Boundary Check
    for (let i = 0; i < updates.length; i++) {
      const item = updates[i];
      if (!item || typeof item !== 'object') {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_INVENTORY_UPDATE',
            message: `Update item at index ${i} must be an object.`,
            requestId
          }
        });
      }

      // Check if update item explicitly targets a foreign hotel ID
      const itemHotelId = item.hotelId || item.hotel_id;
      if (itemHotelId && itemHotelId !== 'hotel' && itemHotelId !== hotelId) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'HOTEL_ACCESS_DENIED',
            message: `Cross-hotel inventory updates are strictly prohibited. Update item at index ${i} targets hotel ${itemHotelId}, but active authorized hotel is ${hotelId}.`,
            hotelId,
            foreignHotelId: itemHotelId,
            requestId
          }
        });
      }

      const rawDate = item.date;
      const catId = item.roomCategoryId || item.room_category_id;
      const normDate = normalizeDateStr(rawDate);

      if (!normDate || !dateRegex.test(normDate) || isNaN(Date.parse(normDate))) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_INVENTORY_UPDATE',
            message: `Invalid date '${rawDate}' at index ${i}. Dates must be valid calendar dates formatted as YYYY-MM-DD.`,
            requestId
          }
        });
      }

      if (!catId || typeof catId !== 'string') {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_INVENTORY_UPDATE',
            message: `Update item at index ${i} must contain a valid roomCategoryId string.`,
            requestId
          }
        });
      }

      // Base rate validation
      if (item.baseRate !== undefined && item.baseRate !== null && item.baseRate !== '') {
        const val = Number(item.baseRate);
        if (isNaN(val) || val < 0) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'INVALID_INVENTORY_UPDATE',
              message: `Base rate at index ${i} must be a non-negative number. Received: ${item.baseRate}`,
              requestId
            }
          });
        }
      }

      // Channel rate validation
      if (item.channelRate !== undefined && item.channelRate !== null && item.channelRate !== '') {
        const val = Number(item.channelRate);
        if (isNaN(val) || val < 0) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'INVALID_INVENTORY_UPDATE',
              message: `Channel rate at index ${i} must be a non-negative number. Received: ${item.channelRate}`,
              requestId
            }
          });
        }
      }

      // Availability validation
      if (item.availability !== undefined && item.availability !== null && item.availability !== '') {
        const val = Number(item.availability);
        if (isNaN(val) || val < 0) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'INVALID_INVENTORY_UPDATE',
              message: `Availability at index ${i} must be a non-negative integer. Received: ${item.availability}`,
              requestId
            }
          });
        }
      }

      // Min stay validation
      if (item.minStay !== undefined && item.minStay !== null && item.minStay !== '') {
        const val = Number(item.minStay);
        if (isNaN(val) || val < 1) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'INVALID_INVENTORY_UPDATE',
              message: `Min stay at index ${i} must be an integer >= 1. Received: ${item.minStay}`,
              requestId
            }
          });
        }
      }

      // Max stay validation
      if (item.maxStay !== undefined && item.maxStay !== null && item.maxStay !== '') {
        const val = Number(item.maxStay);
        if (isNaN(val) || val < 0) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'INVALID_INVENTORY_UPDATE',
              message: `Max stay at index ${i} must be a non-negative integer. Received: ${item.maxStay}`,
              requestId
            }
          });
        }
      }
    }

    const targetDates = [...new Set(updates.map(u => normalizeDateStr(u.date)).filter(Boolean))].sort();
    const targetCatIds = [...new Set(updates.map(u => u.roomCategoryId || u.room_category_id).filter(Boolean))];

    if (targetDates.length === 0 || targetCatIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_INVENTORY_UPDATE',
          message: 'Each update item must contain a valid date and roomCategoryId.',
          requestId
        }
      });
    }

    const minDate = targetDates[0];
    const maxDate = targetDates[targetDates.length - 1];
    if (minDate > maxDate) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_INVENTORY_UPDATE',
          message: 'Start date must be on or before end date.',
          requestId
        }
      });
    }

    // 3. Verify target room categories belong to this authorized hotel
    // NOTE: We query by ID alone first (RLS-safe for super-admin sessions), then verify
    // hotel_id ownership in application code. This prevents a subtle RLS issue where
    // combining .eq('hotel_id', x) with .in('id', [...]) can return empty results even
    // for valid categories when using an auth-session client without service role key.
    const { data: dbCategories, error: catFetchErr } = await dbClient
      .from('room_categories')
      .select('id, name, hotel_id')
      .in('id', targetCatIds);

    if (catFetchErr) {
      console.error('[inventory-restrictions/patch] Error fetching room categories:', catFetchErr);
      throw catFetchErr;
    }

    const foundCatMap = new Map((dbCategories || []).map(c => [c.id, c]));

    // Check 1: category UUID doesn't exist in the DB at all
    const missingCatIds = targetCatIds.filter(id => !foundCatMap.has(id));
    if (missingCatIds.length > 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_ROOM_CATEGORY_FOR_HOTEL',
          message: `One or more room categories do not exist for this hotel: ${missingCatIds.join(', ')}`,
          missingCategories: missingCatIds,
          hotelId,
          requestId
        }
      });
    }

    // Check 2: category exists but belongs to a DIFFERENT hotel — cross-hotel contamination
    const foreignCatIds = targetCatIds.filter(id => {
      const cat = foundCatMap.get(id);
      return cat && cat.hotel_id !== hotelId;
    });
    if (foreignCatIds.length > 0) {
      const foreignDetails = foreignCatIds.map(id => {
        const cat = foundCatMap.get(id);
        return `${id} (belongs to hotel ${cat?.hotel_id || 'unknown'})`;
      });
      console.error(`[inventory-restrictions/patch] 🔒 CROSS-HOTEL CONTAMINATION DETECTED: request for hotel ${hotelId} contains foreign categories: ${foreignDetails.join(', ')}`);
      return res.status(403).json({
        success: false,
        error: {
          code: 'HOTEL_ACCESS_DENIED',
          message: `Cross-hotel inventory update blocked. One or more room categories belong to a different property: ${foreignCatIds.join(', ')}`,
          foreignCategories: foreignCatIds,
          hotelId,
          requestId
        }
      });
    }


    // 3.5. Verify target rate plans belong to this authorized hotel (if specified)
    // Same RLS-safe approach as room category validation above.
    const targetRatePlanIds = [...new Set(updates.map(u => u.ratePlanId || u.rate_plan_id).filter(Boolean))];
    if (targetRatePlanIds.length > 0) {
      const { data: dbRatePlans, error: planFetchErr } = await dbClient
        .from('rate_plans')
        .select('id, plan_name, hotel_id')
        .in('id', targetRatePlanIds);

      if (planFetchErr) {
        console.error('[inventory-restrictions/patch] Error fetching rate plans:', planFetchErr);
        throw planFetchErr;
      }

      const foundPlanMap = new Map((dbRatePlans || []).map(p => [p.id, p]));
      const missingPlanIds = targetRatePlanIds.filter(id => !foundPlanMap.has(id));
      if (missingPlanIds.length > 0) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_RATE_PLAN_FOR_HOTEL',
            message: `One or more rate plans do not exist for this hotel: ${missingPlanIds.join(', ')}`,
            missingRatePlans: missingPlanIds,
            hotelId,
            requestId
          }
        });
      }

      // Cross-hotel rate plan check
      const foreignPlanIds = targetRatePlanIds.filter(id => {
        const plan = foundPlanMap.get(id);
        return plan && plan.hotel_id !== hotelId;
      });
      if (foreignPlanIds.length > 0) {
        console.error(`[inventory-restrictions/patch] 🔒 CROSS-HOTEL RATE PLAN CONTAMINATION: hotel ${hotelId} contains foreign rate plans: ${foreignPlanIds.join(', ')}`);
        return res.status(403).json({
          success: false,
          error: {
            code: 'HOTEL_ACCESS_DENIED',
            message: `Cross-hotel rate plan update blocked. One or more rate plans belong to a different property.`,
            foreignRatePlans: foreignPlanIds,
            hotelId,
            requestId
          }
        });
      }
    }

    // 3.6. Query authoritative physical room capacity per category for capacity bounds enforcement
    const { data: catRooms, error: catRoomsErr } = await dbClient
      .from('rooms')
      .select('id, category_id, is_active')
      .eq('hotel_id', hotelId)
      .in('category_id', targetCatIds);

    if (catRoomsErr) {
      console.error('[inventory-restrictions/patch] Error fetching rooms for capacity validation:', catRoomsErr);
      throw catRoomsErr;
    }

    const physicalCapacities = {};
    (catRooms || []).forEach(r => {
      if (r.is_active !== false && r.category_id) {
        physicalCapacities[r.category_id] = (physicalCapacities[r.category_id] || 0) + 1;
      }
    });

    // 4. Query existing records for target tuples
    const { data: existingRows, error: fetchErr } = await dbClient
      .from('channel_inventory_restrictions')
      .select('*')
      .eq('hotel_id', hotelId)
      .in('date', targetDates)
      .in('room_category_id', targetCatIds);

    if (fetchErr) {
      console.error('[inventory-restrictions/patch] Error fetching existing rows:', fetchErr);
      throw fetchErr;
    }

    const existingMap = new Map();
    (existingRows || []).forEach(row => {
      existingMap.set(`${row.room_category_id}|${row.date}`, row);
    });

    // 5. Deduplicate / coalesce updates by (room_category_id, date)
    const coalescedMap = new Map();
    for (const u of updates) {
      const catId = u.roomCategoryId || u.room_category_id;
      const d = normalizeDateStr(u.date);
      if (!catId || !d) continue;
      const key = `${catId}|${d}`;
      const prev = coalescedMap.get(key) || {};
      coalescedMap.set(key, { ...prev, ...u, room_category_id: catId, date: d });
    }

    // 6. Construct merged payload with true patch semantics
    const mergedPayload = [];
    let hasRate = false;
    let hasInv = false;

    for (const [key, patch] of coalescedMap.entries()) {
      const existing = existingMap.get(key);

      const merged = {
        hotel_id: hotelId,
        room_category_id: patch.room_category_id,
        date: patch.date,
        updated_at: new Date().toISOString()
      };

      // Base Rate: only update if provided
      if (patch.baseRate !== undefined || patch.base_rate !== undefined) {
        hasRate = true;
        const raw = patch.baseRate !== undefined ? patch.baseRate : patch.base_rate;
        merged.base_rate = raw === null ? 0 : Math.max(0, parseFloat(raw) || 0);
      } else if (existing) {
        merged.base_rate = existing.base_rate ?? 0;
      } else {
        merged.base_rate = 0;
      }

      // Channel Rate: only update if provided
      if (patch.channelRate !== undefined || patch.channel_rate !== undefined) {
        hasRate = true;
        const raw = patch.channelRate !== undefined ? patch.channelRate : patch.channel_rate;
        merged.channel_rate = raw === null ? 0 : Math.max(0, parseFloat(raw) || 0);
      } else if (existing) {
        merged.channel_rate = existing.channel_rate ?? 0;
      } else {
        merged.channel_rate = 0;
      }

      // Availability: only update if provided, strictly validated against registered physical room capacity
      if (patch.availability !== undefined) {
        hasInv = true;
        if (patch.availability === null || patch.availability === '') {
          merged.availability = null;
        } else {
          const reqAvail = parseInt(patch.availability);
          if (isNaN(reqAvail) || reqAvail < 0) {
            return res.status(400).json({
              success: false,
              error: {
                code: 'INVALID_INVENTORY_VALUE',
                message: 'Availability count cannot be negative or invalid.',
                hotelId,
                requestId
              }
            });
          }
          const maxCapacity = physicalCapacities[patch.room_category_id] || 0;
          if (reqAvail > maxCapacity) {
            const catName = foundCatMap.get(patch.room_category_id)?.name || patch.room_category_id;
            return res.status(400).json({
              success: false,
              error: {
                code: 'EXCEEDS_PHYSICAL_CAPACITY',
                message: `Availability (${reqAvail}) cannot exceed physical room capacity (${maxCapacity}) for category "${catName}".`,
                categoryId: patch.room_category_id,
                categoryName: catName,
                physicalCapacity: maxCapacity,
                requestedAvailability: reqAvail,
                hotelId,
                requestId
              }
            });
          }
          merged.availability = reqAvail;
        }
      } else if (existing) {
        const maxCapacity = physicalCapacities[patch.room_category_id] || 0;
        merged.availability = existing.availability !== null ? Math.min(existing.availability, maxCapacity) : null;
      } else {
        merged.availability = null;
      }

      // Stop Sell: only update if provided
      if (patch.stopSell !== undefined || patch.stop_sell !== undefined) {
        hasInv = true;
        const raw = patch.stopSell !== undefined ? patch.stopSell : patch.stop_sell;
        merged.stop_sell = Boolean(raw);
      } else if (existing) {
        merged.stop_sell = Boolean(existing.stop_sell);
      } else {
        merged.stop_sell = false;
      }

      // Min Stay: only update if provided
      if (patch.minStay !== undefined || patch.min_stay !== undefined) {
        hasInv = true;
        const raw = patch.minStay !== undefined ? patch.minStay : patch.min_stay;
        merged.min_stay = raw === null ? 1 : Math.max(1, parseInt(raw) || 1);
      } else if (existing) {
        merged.min_stay = existing.min_stay ?? 1;
      } else {
        merged.min_stay = 1;
      }

      // Max Stay: only update if provided
      if (patch.maxStay !== undefined || patch.max_stay !== undefined) {
        hasInv = true;
        const raw = patch.maxStay !== undefined ? patch.maxStay : patch.max_stay;
        merged.max_stay = raw === null ? 0 : Math.max(0, parseInt(raw) || 0);
      } else if (existing) {
        merged.max_stay = existing.max_stay ?? 0;
      } else {
        merged.max_stay = 0;
      }

      // Closed to Arrival (CTA): only update if provided
      if (patch.closedToArrival !== undefined || patch.closed_to_arrival !== undefined) {
        hasInv = true;
        const raw = patch.closedToArrival !== undefined ? patch.closedToArrival : patch.closed_to_arrival;
        merged.closed_to_arrival = Boolean(raw);
      } else if (existing) {
        merged.closed_to_arrival = Boolean(existing.closed_to_arrival);
      } else {
        merged.closed_to_arrival = false;
      }

      // Closed to Departure (CTD): only update if provided
      if (patch.closedToDeparture !== undefined || patch.closed_to_departure !== undefined) {
        hasInv = true;
        const raw = patch.closedToDeparture !== undefined ? patch.closedToDeparture : patch.closed_to_departure;
        merged.closed_to_departure = Boolean(raw);
      } else if (existing) {
        merged.closed_to_departure = Boolean(existing.closed_to_departure);
      } else {
        merged.closed_to_departure = false;
      }

      delete merged.id;
      mergedPayload.push(merged);
    }

    // 7. Atomic Upsert into database
    const { error: upsertErr } = await dbClient
      .from('channel_inventory_restrictions')
      .upsert(mergedPayload, { onConflict: 'hotel_id,room_category_id,date' });

    if (upsertErr) {
      console.error('[inventory-restrictions/patch] Upsert error:', upsertErr);
      throw upsertErr;
    }

    // 7.5. Audit logging for bulk inventory & rate updates
    try {
      const auditEntries = mergedPayload.map(m => {
        const oldRow = existingMap.get(`${m.room_category_id}|${m.date}`);
        return {
          hotel_id: hotelId,
          user_id: req.user?.id || req.auth?.userId || 'system',
          room_category_id: m.room_category_id,
          date: m.date,
          old_availability: oldRow?.availability ?? null,
          new_availability: m.availability,
          old_rate: oldRow?.base_rate ?? 0,
          new_rate: m.base_rate,
          timestamp: m.updated_at,
          source: 'bulk_update'
        };
      });

      await dbClient.from('channel_sync_logs').insert({
        hotel_id: hotelId,
        log_type: 'BULK_UPDATE',
        direction: 'outbound',
        status: 'SUCCESS',
        message: `Bulk update applied: ${mergedPayload.length} record updates across ${targetCatIds.length} categories (${minDate} to ${maxDate})`,
        date_range: `${minDate} to ${maxDate}`,
        error_detail: JSON.stringify(auditEntries.slice(0, 50))
      });
    } catch (auditErr) {
      console.warn('[inventory-restrictions/patch] Audit logging warning:', auditErr.message);
    }

    // 8. Determine external channel manager configuration state
    let isChannelConfigured = false;
    try {
      const config = await getChannelProviderConfig(hotelId, requestId, dbClient);
      if (config && config.hotelCode && config.credentialPresent) {
        isChannelConfigured = true;
      }
    } catch {
      isChannelConfigured = false;
    }

    // 9. Automatic Channel Manager Sync (only if configured and not skipped)
    let rateSyncResult = null;
    let invSyncResult = null;
    let externalSync = null;
    let syncHadFailure = false;

    if (!isChannelConfigured) {
      externalSync = {
        success: false,
        status: 'NOT_CONFIGURED',
        message: 'Channel manager integration is not configured for this hotel.'
      };
    } else if (skipSync) {
      externalSync = {
        success: true,
        status: 'SKIPPED',
        message: 'External channel synchronization skipped by request.'
      };
    } else {
      if (hasRate) {
        try {
          rateSyncResult = await syncRates({
            hotelId,
            startDate: minDate,
            endDate: maxDate,
            roomCategoryIds: targetCatIds,
            triggeredBy: 'bulk_update_rates',
            client: dbClient
          });
          if (!rateSyncResult || rateSyncResult.success === false || rateSyncResult.verified === false) {
            syncHadFailure = true;
          }
        } catch (rErr) {
          console.warn('[inventory-restrictions/patch] Rate sync non-fatal warning:', rErr.message);
          rateSyncResult = { success: false, error: rErr.message, code: rErr.code || 'RATE_SYNC_ERROR' };
          syncHadFailure = true;
        }
      }

      if (hasInv) {
        try {
          invSyncResult = await syncInventory({
            hotelId,
            startDate: minDate,
            endDate: maxDate,
            roomCategoryIds: targetCatIds,
            triggeredBy: 'bulk_update_inventory',
            client: dbClient
          });
          if (!invSyncResult || invSyncResult.success === false || invSyncResult.verified === false) {
            syncHadFailure = true;
          }
        } catch (iErr) {
          console.warn('[inventory-restrictions/patch] Inventory sync non-fatal warning:', iErr.message);
          invSyncResult = { success: false, error: iErr.message, code: iErr.code || 'INVENTORY_SYNC_ERROR' };
          syncHadFailure = true;
        }
      }

      const failureReasons = [];
      if (hasRate && rateSyncResult?.error) failureReasons.push(`Rate Sync: ${rateSyncResult.error}`);
      if (hasRate && rateSyncResult?.verified === false && rateSyncResult?.discrepancies?.length) {
        failureReasons.push(`Rate Verification: ${rateSyncResult.discrepancies.length} discrepancy detected`);
      }
      if (hasInv && invSyncResult?.error) failureReasons.push(`Inventory Sync: ${invSyncResult.error}`);
      if (hasInv && invSyncResult?.verified === false && invSyncResult?.discrepancies?.length) {
        failureReasons.push(`Inventory Verification: ${invSyncResult.discrepancies.length} discrepancy detected`);
      }

      const overallSyncStatus = !syncHadFailure
        ? 'VERIFIED'
        : ((rateSyncResult?.success && rateSyncResult?.verified) || (invSyncResult?.success && invSyncResult?.verified) ? 'PARTIAL_SUCCESS' : 'FAILED');

      externalSync = {
        success: !syncHadFailure,
        status: overallSyncStatus,
        message: failureReasons.length > 0 
          ? failureReasons.join('; ') 
          : (!syncHadFailure ? 'All channel manager updates synchronized and verified.' : 'External channel manager synchronization reported an issue.'),
        failureReasons,
        rateSync: rateSyncResult,
        inventorySync: invSyncResult
      };
    }

    const allVerified = Boolean(
      isChannelConfigured &&
      !skipSync &&
      !syncHadFailure &&
      (!hasRate || rateSyncResult?.verified === true) &&
      (!hasInv || invSyncResult?.verified === true)
    );

    const updated = mergedPayload.map(m => ({
      roomCategoryId: m.room_category_id,
      date: m.date,
      availability: m.availability,
      baseRate: m.base_rate,
      channelRate: m.channel_rate,
      minStay: m.min_stay,
      maxStay: m.max_stay,
      stopSell: m.stop_sell,
      closedToArrival: m.closed_to_arrival,
      closedToDeparture: m.closed_to_departure
    }));

    const responseMessage = isChannelConfigured && allVerified
      ? `Successfully saved ${mergedPayload.length} record updates. All channel manager updates verified.`
      : isChannelConfigured && !allVerified
      ? `Successfully saved ${mergedPayload.length} record updates. External channel sync requires attention.`
      : `Successfully saved ${mergedPayload.length} record updates. Channel manager not configured — local save only.`;

    res.json({
      success: true,
      updatedCount: mergedPayload.length,
      updated,
      localUpdate: {
        success: true,
        count: mergedPayload.length
      },
      externalSync,
      hasRate,
      hasInv,
      dateRange: `${minDate} to ${maxDate}`,
      allVerified,
      rateSync: rateSyncResult,
      inventorySync: invSyncResult,
      message: responseMessage,
      requestId
    });
  } catch (err) {
    console.error('[POST /api/channels/inventory-restrictions/patch] Fatal error:', err);
    res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'INVENTORY_PATCH_FAILED',
        message: err.message || 'Failed to apply bulk inventory and rate patches.',
        requestId
      }
    });
  }
});

/**
 * GET /api/channels/sync/status
 * Fetches latest channel sync logs and live health state
 */
router.get('/sync/status', checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId;
  if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

  try {
    const { data: recentLogs } = await supabaseServiceRole
      .from('channel_sync_logs')
      .select('*')
      .eq('hotel_id', hotelId)
      .order('created_at', { ascending: false })
      .limit(20);

    res.json({
      success: true,
      logs: recentLogs || [],
      requestId: req.requestId
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/live-sync
 * Centralized live synchronization endpoint.
 * Coordinates reservation reconciliation with external channel manager.
 * Used by page-open auto-sync and manual "Sync Now" button.
 */
router.get('/live-sync', (req, res) => {
  const requestId = req.requestId || `SYNC-${Date.now()}`;
  res.status(200).json({
    success: true,
    status: 'READY',
    message: 'Channel live-sync service is operational. Use POST with authorization to trigger sync.',
    requestId
  });
});

router.post('/live-sync', checkAuth, async (req, res) => {
  const startTime = Date.now();
  const hotelId = req.hotelId || req.auth?.hotelId;
  const requestId = req.requestId || `SYNC-${Date.now()}`;

  if (!hotelId) {
    return res.status(400).json({
      success: false,
      status: 'FAILED',
      code: 'HOTEL_CONTEXT_REQUIRED',
      message: 'Hotel context is required.',
      requestId
    });
  }

  try {
    // 1. Resolve channel configuration
    let config;
    try {
      config = await getChannelProviderConfig(hotelId, requestId, req.scopedSupabase);
    } catch (cfgErr) {
      return res.status(200).json({
        success: false,
        status: 'NOT_CONFIGURED',
        code: 'NOT_CONFIGURED',
        message: 'Channel integration is not configured for this hotel.',
        stats: {
          records_fetched: 0,
          records_created: 0,
          records_updated: 0,
          records_cancelled: 0,
          records_unmapped: 0,
          records_failed: 0
        },
        requestId
      });
    }

    if (!config || !config.hotelCode) {
      return res.status(200).json({
        success: false,
        status: 'NOT_CONFIGURED',
        code: 'NOT_CONFIGURED',
        message: 'Channel integration hotel code is not configured.',
        stats: {
          records_fetched: 0,
          records_created: 0,
          records_updated: 0,
          records_cancelled: 0,
          records_unmapped: 0,
          records_failed: 0
        },
        requestId
      });
    }

    // 2. Define rolling sync window (-7 days to +90 days)
    const today = new Date();
    const startDate = req.body?.startDate || new Date(today.getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const endDate = req.body?.endDate || new Date(today.getTime() + 90 * 86400000).toISOString().slice(0, 10);

    // 3. Fetch real OTA reservations from provider safely
    let rawReservations = [];
    try {
      rawReservations = await aiosellService.fetchReservations(startDate, endDate, config);
    } catch (fetchErr) {
      console.warn(`[live-sync] Upstream error fetching reservations:`, fetchErr.message);
      const isAuthErr = fetchErr.status === 401 || fetchErr.status === 403 || fetchErr.code === 'PROVIDER_AUTHENTICATION_FAILED';
      const isNotFound = fetchErr.status === 404 || fetchErr.code === 'PROVIDER_PROPERTY_NOT_FOUND';
      const statusType = isAuthErr ? 'NOT_AUTHORIZED' : isNotFound ? 'NOT_CONFIGURED' : 'UPSTREAM_ERROR';
      const errorMsg = fetchErr.message || 'External channel manager reservation fetch failed.';

      await supabaseServiceRole.from('channel_sync_logs').insert({
        hotel_id: hotelId,
        log_type: 'LIVE_SYNC',
        direction: 'inbound',
        status: statusType,
        message: `Sync failed: ${errorMsg}`,
        error_detail: errorMsg
      });

      return res.status(200).json({
        success: false,
        status: statusType,
        code: fetchErr.code || (isAuthErr ? 'PROVIDER_AUTHENTICATION_FAILED' : 'UPSTREAM_FETCH_FAILED'),
        message: errorMsg,
        stats: {
          records_fetched: 0,
          records_created: 0,
          records_updated: 0,
          records_cancelled: 0,
          records_unmapped: 0,
          records_failed: 0
        },
        requestId
      });
    }

    let list = [];
    if (Array.isArray(rawReservations)) list = rawReservations;
    else if (rawReservations && Array.isArray(rawReservations.data)) list = rawReservations.data;
    else if (rawReservations && Array.isArray(rawReservations.reservations)) list = rawReservations.reservations;

    const stats = {
      fetched: list.length,
      created: 0,
      updated: 0,
      cancelled: 0,
      unmapped: 0,
      failed: 0
    };
    const errors = [];

    // 5. Pre-fetch existing OTA reservations for this hotel in one batch to eliminate N+1 round trips
    const bookingIds = list.map(r => String(r.bookingId || r.reservation_id || r.id)).filter(Boolean);
    const existingMap = new Map();
    if (bookingIds.length > 0) {
      try {
        const { data: existingRecords } = await supabaseServiceRole
          .from('channel_ota_reservations')
          .select('id, ota_booking_id, booking_status, amount, check_in_date, check_out_date, reservation_id')
          .eq('hotel_id', hotelId)
          .in('ota_booking_id', bookingIds);
        if (existingRecords) {
          for (const rec of existingRecords) {
            existingMap.set(String(rec.ota_booking_id), rec);
          }
        }
      } catch (prefetchErr) {
        console.warn('[live-sync] Could not prefetch existing OTA records:', prefetchErr.message);
      }
    }

    // Process reservations in parallel batches; unchanged existing records are confirmed immediately
    const BATCH_SIZE = 4;
    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      const chunk = list.slice(i, i + BATCH_SIZE);
      await Promise.all(
        chunk.map(async (raw) => {
          try {
            const bId = String(raw.bookingId || raw.reservation_id || raw.id);
            const existing = existingMap.get(bId);
            const rawStatus = (raw.status || '').toLowerCase();
            const isCancelled = rawStatus === 'cancelled' || raw.action === 'cancel';

            // Fast-path: If reservation already exists and has identical state, avoid repeating 5 DB operations
            if (existing && existing.reservation_id) {
              const existingCancelled = existing.booking_status === 'cancelled';
              if (isCancelled && existingCancelled) {
                stats.cancelled++;
                return;
              }
              if (!isCancelled && existing.booking_status === 'confirmed') {
                const ciMatch = !raw.startDate || raw.startDate.slice(0, 10) === existing.check_in_date;
                const coMatch = !raw.endDate || raw.endDate.slice(0, 10) === existing.check_out_date;
                if (ciMatch && coMatch) {
                  stats.updated++;
                  return;
                }
              }
            }

            // New reservation or genuine status/date change: execute full idempotent sync
            const payload = parseWebhookPayload({
              ...raw,
              hotelCode: config.hotelCode,
              action: raw.action || (isCancelled ? 'cancel' : 'book')
            });

            const resResult = await processAiosellReservation(payload, hotelId, { isLiveSync: true, skipDelivery: true });
            if (resResult.status === 'mapping_required') {
              stats.unmapped++;
            } else if (resResult.status === 'imported') {
              stats.created++;
            } else if (resResult.status === 'updated') {
              stats.updated++;
            } else if (resResult.status === 'cancelled') {
              stats.cancelled++;
            } else if (resResult.status === 'failed') {
              stats.failed++;
            } else {
              stats.updated++;
            }
          } catch (err) {
            stats.failed++;
            errors.push(err.message || 'Processing error');
          }
        })
      );
    }

    // 6. Authoritative PMS Inventory Reconciliation (Awaited for Vercel Serverless Safety)
    let reconciliationResult = null;
    try {
      const todayKolkata = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const reconcileStart = (startDate && startDate >= todayKolkata) ? startDate : todayKolkata;
      const reconcileEnd = (endDate && endDate >= reconcileStart) ? endDate : new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

      reconciliationResult = await reconcileInventory({
        hotelId,
        startDate: reconcileStart,
        endDate: reconcileEnd,
        autoRepair: true
      });
    } catch (recErr) {
      console.warn('[live-sync] Post-reservation reconciliation error:', recErr.message);
      reconciliationResult = { success: false, error: recErr.message };
    }

    // 7. Determine final sync status
    let overallStatus = 'SUCCESS';
    if (stats.failed > 0 && stats.created === 0 && stats.updated === 0 && stats.cancelled === 0) {
      overallStatus = 'FAILED';
    } else if (stats.unmapped > 0 || stats.failed > 0 || reconciliationResult?.status === 'FAILED') {
      overallStatus = 'PARTIAL_SUCCESS';
    }

    const now = new Date().toISOString();
    const durationMs = Date.now() - startTime;
    const summaryMsg = `Live sync completed: ${stats.fetched} fetched, ${stats.created} created, ${stats.updated} updated, ${stats.cancelled} cancelled, ${stats.unmapped} unmapped, ${stats.failed} failed, reconciliation: ${reconciliationResult?.verified ? 'VERIFIED' : (reconciliationResult?.status || 'SKIPPED')} (${durationMs}ms)`;

    // 8. Update channel connections timestamps
    try {
      await supabaseServiceRole
        .from('channel_connections')
        .update({
          last_sync_at: now,
          ...(overallStatus !== 'FAILED' ? { last_successful_sync_at: now } : {}),
          last_sync_status: overallStatus.toLowerCase(),
          last_error: errors.length > 0 ? errors[0] : null,
          updated_at: now
        })
        .eq('hotel_id', hotelId);
    } catch (connErr) {
      console.warn('[live-sync] Could not update channel_connections:', connErr.message);
    }

    // 9. Log to channel_sync_logs
    try {
      await supabaseServiceRole.from('channel_sync_logs').insert({
        hotel_id: hotelId,
        log_type: 'LIVE_SYNC',
        direction: 'inbound',
        status: overallStatus,
        message: summaryMsg,
        date_range: `${startDate} to ${endDate}`,
        error_detail: errors.length > 0 ? JSON.stringify(errors.slice(0, 5)) : null
      });
    } catch (logErr) {
      console.warn('[live-sync] Could not insert channel_sync_logs:', logErr.message);
    }

    return res.json({
      success: overallStatus === 'SUCCESS' || overallStatus === 'PARTIAL_SUCCESS',
      status: overallStatus,
      message: summaryMsg,
      last_sync_at: now,
      stats: {
        records_fetched: stats.fetched,
        records_created: stats.created,
        records_updated: stats.updated,
        records_cancelled: stats.cancelled,
        records_unmapped: stats.unmapped,
        records_failed: stats.failed
      },
      reconciliation: reconciliationResult,
      durationMs,
      dateRange: `${startDate} to ${endDate}`,
      errors: errors.slice(0, 5),
      requestId
    });

  } catch (err) {
    console.error('Error executing live sync:', err);
    try {
      await supabaseServiceRole.from('channel_sync_logs').insert({
        hotel_id: hotelId,
        log_type: 'LIVE_SYNC',
        direction: 'inbound',
        status: 'FAILED',
        message: 'Live sync failed with server error',
        error_detail: err.message || 'Unknown server error'
      });
    } catch (logErr) {
      console.warn('[live-sync] Could not write failure log:', logErr.message);
    }

    return res.status(200).json({
      success: false,
      status: 'SERVER_ERROR',
      code: err.code || 'LIVE_SYNC_FAILED',
      message: err.message || 'Failed to execute live synchronization',
      stats: {
        records_fetched: 0,
        records_created: 0,
        records_updated: 0,
        records_cancelled: 0,
        records_unmapped: 0,
        records_failed: 0
      },
      requestId
    });
  }
});

/**
 * POST /api/channels/reconcile-inventory
 * Authoritative Inventory Reconciliation Endpoint.
 * Compares authoritative PMS availability against external channel manager and repairs any discrepancies.
 */
router.post('/reconcile-inventory', checkAuth, async (req, res) => {
  const hotelId = req.hotelId || req.auth?.hotelId;
  const requestId = req.requestId || `REC-${Date.now()}`;
  if (!hotelId) {
    return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId });
  }

  try {
    const { startDate, endDate, roomCategoryIds, autoRepair = true } = req.body || {};
    const result = await reconcileInventory({
      hotelId,
      startDate,
      endDate,
      roomCategoryIds,
      autoRepair
    });

    return res.json({
      success: true,
      requestId,
      ...result
    });
  } catch (err) {
    console.error('[channels/reconcile-inventory] Error:', err);
    return res.status(500).json({
      success: false,
      code: 'RECONCILIATION_FAILED',
      message: err.message || 'Reconciliation failed',
      requestId
    });
  }
});

/**
 * GET /api/channels/catalog
 * Returns list of supported distribution channels.
 */
router.get('/catalog', checkAuth, async (req, res) => {
  const catalog = [
    { type: 'mmt', label: 'MakeMyTrip', short: 'MMT' },
    { type: 'goibibo', label: 'Goibibo', short: 'G' },
    { type: 'booking_com', label: 'Booking.com', short: 'B' },
    { type: 'agoda', label: 'Agoda', short: 'A' },
    { type: 'expedia', label: 'Expedia', short: 'E' },
    { type: 'airbnb', label: 'Airbnb', short: 'AB' },
    { type: 'cleartrip', label: 'Cleartrip', short: 'C' },
    { type: 'easemytrip', label: 'EaseMyTrip', short: 'EMT' },
    { type: 'hotels_com', label: 'Hotels.com', short: 'H' },
    { type: 'trip_com', label: 'Trip.com', short: 'T' },
    { type: 'yatra', label: 'Yatra / Travelguru', short: 'Y' },
  ];
  res.json(catalog);
});

/**
 * GET /api/channels/:channelId
 * Returns a single channel with its mapping and sync statistics.
 */
router.get('/:channelId', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!channelId || !UUID_REGEX.test(channelId)) {
      return res.status(400).json({ success: false, code: 'INVALID_CHANNEL_ID', message: 'Channel ID must be a valid UUID.', requestId: req.requestId });
    }
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data: channel, error } = await supabaseServiceRole
      .from('channel_connections')
      .select('*')
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .single();

    if (error || !channel) {
      return res.status(404).json({ success: false, code: 'CHANNEL_NOT_FOUND', message: 'Channel connection not found', requestId: req.requestId });
    }

    // Fetch mappings count
    const { data: mappings } = await supabaseServiceRole
      .from('channel_rate_mappings')
      .select('id, room_category_id, rate_plan_id, status')
      .eq('hotel_id', hotelId)
      .or(`channel_connection_id.eq.${channelId},channel_connection_id.is.null`);

    // Fetch categories count
    const { count: totalCategories } = await supabaseServiceRole
      .from('room_categories')
      .select('id', { count: 'exact', head: true })
      .eq('hotel_id', hotelId)
      .eq('is_active', true);

    // Fetch rate plans count
    const { count: totalRatePlans } = await supabaseServiceRole
      .from('rate_plans')
      .select('id', { count: 'exact', head: true })
      .eq('hotel_id', hotelId)
      .eq('is_active', true);

    const mappedRooms = new Set((mappings || []).filter(m => m.status === 'mapped' && m.room_category_id).map(m => m.room_category_id)).size;
    const mappedRates = new Set((mappings || []).filter(m => m.status === 'mapped' && m.rate_plan_id).map(m => m.rate_plan_id)).size;

    // Fetch future reservations count
    const today = new Date().toISOString().split('T')[0];
    const { count: futureReservationsCount } = await supabaseServiceRole
      .from('channel_ota_reservations')
      .select('id', { count: 'exact', head: true })
      .eq('hotel_id', hotelId)
      .gte('check_in_date', today);

    // Fetch sync errors count
    const { count: syncErrorsCount } = await supabaseServiceRole
      .from('channel_sync_logs')
      .select('id', { count: 'exact', head: true })
      .eq('hotel_id', hotelId)
      .eq('status', 'failure');

    const base = normalizeChannel(channel);
    res.json({
      ...base,
      stats: {
        totalRooms: totalCategories || 0,
        mappedRooms,
        totalRatePlans: totalRatePlans || 0,
        mappedRates,
        futureReservations: futureReservationsCount || 0,
        syncErrors: syncErrorsCount || 0,
      },
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error fetching channel details:', err);
    res.status(500).json({ success: false, code: 'CHANNEL_DETAILS_FAILED', message: 'Failed to fetch channel details', requestId: req.requestId });
  }
});

/**
 * PATCH /api/channels/:channelId
 * Update channel settings (external ID, enabled state, connection status).
 * Super Admin ONLY.
 */
router.patch('/:channelId', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    const { externalChannelId, isEnabled, connectionStatus, mappingStatus, status } = req.body;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    // Fetch existing channel
    const { data: existing, error: findErr } = await supabaseServiceRole
      .from('channel_connections')
      .select('*')
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .maybeSingle();

    if (findErr || !existing) {
      return res.status(404).json({ success: false, code: 'CHANNEL_NOT_FOUND', message: 'Channel connection not found for this hotel.', requestId: req.requestId });
    }

    const updates = { updated_at: new Date().toISOString() };
    if (externalChannelId !== undefined) updates.external_channel_id = externalChannelId || null;
    if (isEnabled !== undefined) updates.is_enabled = Boolean(isEnabled);
    if (connectionStatus !== undefined) updates.connection_status = connectionStatus;
    if (mappingStatus !== undefined) updates.mapping_status = mappingStatus;
    if (status !== undefined) updates.status = status;

    const { data, error } = await supabaseServiceRole
      .from('channel_connections')
      .update(updates)
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .select()
      .single();

    if (error) throw error;

    await recordChannelAudit({
      req,
      hotelId,
      action: 'UPDATE_CHANNEL',
      recordId: channelId,
      oldValue: { isEnabled: existing.is_enabled, externalChannelId: existing.external_channel_id, status: existing.status },
      newValue: updates,
      severity: 'info',
      metadata: { channelType: existing.channel_type }
    });

    res.json({
      success: true,
      ...normalizeChannel(data),
      channel: normalizeChannel(data)
    });
  } catch (err) {
    console.error('Error updating channel:', err);
    res.status(500).json({ success: false, code: 'CHANNEL_UPDATE_FAILED', message: 'Failed to update channel', requestId: req.requestId });
  }
});

/**
 * DELETE /api/channels/:channelId
 * Disconnect or remove a channel connection.
 * Super Admin ONLY.
 */
router.delete('/:channelId', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data: existing } = await supabaseServiceRole
      .from('channel_connections')
      .select('*')
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .maybeSingle();

    if (!existing) {
      return res.status(404).json({ success: false, code: 'CHANNEL_NOT_FOUND', message: 'Channel connection not found for this hotel.', requestId: req.requestId });
    }

    // Delete mappings for this channel connection
    await supabaseServiceRole
      .from('channel_rate_mappings')
      .delete()
      .eq('channel_connection_id', channelId)
      .eq('hotel_id', hotelId);

    const { error } = await supabaseServiceRole
      .from('channel_connections')
      .delete()
      .eq('id', channelId)
      .eq('hotel_id', hotelId);

    if (error) throw error;

    await recordChannelAudit({
      req,
      hotelId,
      action: 'DELETE_CHANNEL',
      recordId: channelId,
      oldValue: { channelName: existing.channel_name, channelType: existing.channel_type },
      newValue: null,
      severity: 'warning',
      metadata: { channelType: existing.channel_type }
    });

    res.json({ success: true, message: 'Channel connection removed successfully', requestId: req.requestId });
  } catch (err) {
    console.error('Error removing channel:', err);
    res.status(500).json({ success: false, code: 'CHANNEL_DELETE_FAILED', message: 'Failed to remove channel', requestId: req.requestId });
  }
});

/**
 * GET /api/channels/:channelId/mapping-validation
 * Validates required mappings for this channel and hotel before pushes are enabled.
 * Returns mapped vs unmapped categories and rate plans.
 */
router.get('/:channelId/mapping-validation', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data: channel, error: chErr } = await supabaseServiceRole
      .from('channel_connections')
      .select('*')
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .maybeSingle();

    if (chErr || !channel) {
      return res.status(404).json({ success: false, code: 'CHANNEL_NOT_FOUND', message: 'Channel connection not found for this hotel.', requestId: req.requestId });
    }

    const [catsRes, plansRes, mappingsRes] = await Promise.all([
      supabaseServiceRole.from('room_categories').select('id, name, default_tariff').eq('hotel_id', hotelId).eq('is_active', true),
      supabaseServiceRole.from('rate_plans').select('id, plan_name, room_category_id').eq('hotel_id', hotelId),
      supabaseServiceRole.from('channel_rate_mappings').select('*').eq('hotel_id', hotelId).eq('channel_connection_id', channelId)
    ]);

    const activeCategories = catsRes.data || [];
    const activePlans = plansRes.data || [];
    const existingMappings = mappingsRes.data || [];

    const mappedCategoryIds = new Set(
      existingMappings
        .filter(m => m.external_room_code && m.status === 'mapped')
        .map(m => m.room_category_id)
        .filter(Boolean)
    );

    const missingCategories = activeCategories
      .filter(c => !mappedCategoryIds.has(c.id))
      .map(c => ({ id: c.id, name: c.name }));

    const mappedPlanIds = new Set(
      existingMappings
        .filter(m => m.external_rate_plan_code && m.status === 'mapped')
        .map(m => m.rate_plan_id)
        .filter(Boolean)
    );

    const missingPlans = activePlans
      .filter(p => !mappedPlanIds.has(p.id))
      .map(p => ({ id: p.id, name: p.plan_name }));

    const totalCategories = activeCategories.length;
    const mappedCategories = Math.max(0, activeCategories.length - missingCategories.length);
    const isComplete = totalCategories > 0 && missingCategories.length === 0;

    const newMappingStatus = isComplete
      ? 'mapped'
      : mappedCategories > 0
      ? 'partially_mapped'
      : 'unmapped';

    if (channel.mapping_status !== newMappingStatus) {
      await supabaseServiceRole
        .from('channel_connections')
        .update({ mapping_status: newMappingStatus, updated_at: new Date().toISOString() })
        .eq('id', channelId);
    }

    res.json({
      success: true,
      channelId,
      channelName: channel.channel_name,
      mappingStatus: newMappingStatus,
      isComplete,
      canPush: isComplete || mappedCategories > 0,
      totalCategories,
      mappedCategories,
      unmappedCategories: missingCategories.length,
      missingCategories,
      missingRatePlans: missingPlans,
      validationErrors: !isComplete ? [`${missingCategories.length} room categories are not mapped to external OTA codes.`] : [],
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error validating channel mappings:', err);
    res.status(500).json({ success: false, code: 'VALIDATION_FAILED', message: 'Failed to validate channel mappings.', requestId: req.requestId });
  }
});

/**
 * GET /api/channels/:channelId/mappings
 * Fetch room and rate mappings for a specific channel.
 */
router.get('/:channelId/mappings', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data, error } = await supabaseServiceRole
      .from('channel_rate_mappings')
      .select('*')
      .eq('hotel_id', hotelId)
      .or(`channel_connection_id.eq.${channelId},channel_connection_id.is.null`)
      .order('created_at', { ascending: true });

    if (error) throw error;
    const normalizedMappings = (data || []).map(normalizeMapping);
    res.json(normalizedMappings);
  } catch (err) {
    console.error('Error fetching channel mappings:', err);
    res.status(500).json({ success: false, code: 'MAPPINGS_FETCH_FAILED', message: 'Failed to fetch channel mappings', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/:channelId/mappings
 * Batch save/upsert room and rate mappings for this channel.
 * Super Admin ONLY.
 * Strictly verifies that all room category and rate plan IDs belong to the authorized hotel.
 */
router.post('/:channelId/mappings', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    const { mappings } = req.body;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });
    if (!Array.isArray(mappings)) return res.status(400).json({ success: false, code: 'INVALID_MAPPINGS_PAYLOAD', message: 'mappings array required', requestId: req.requestId });

    // Verify channel belongs to this hotel
    const { data: channel, error: chErr } = await supabaseServiceRole
      .from('channel_connections')
      .select('id, channel_type')
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .maybeSingle();

    if (chErr || !channel) {
      return res.status(404).json({ success: false, code: 'CHANNEL_NOT_FOUND', message: 'Channel connection not found for this hotel.', requestId: req.requestId });
    }

    // 1. Cross-hotel category isolation verification
    const roomCatIds = [...new Set(mappings.map(m => m.roomCategoryId || m.room_category_id).filter(Boolean))];
    if (roomCatIds.length > 0) {
      const { data: validCats, error: catErr } = await supabaseServiceRole
        .from('room_categories')
        .select('id')
        .eq('hotel_id', hotelId)
        .in('id', roomCatIds);

      if (catErr) throw catErr;
      const validSet = new Set((validCats || []).map(c => c.id));
      const invalid = roomCatIds.filter(id => !validSet.has(id));
      if (invalid.length > 0) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CROSS_HOTEL_ENTITY',
          message: `Room category ID(s) ${invalid.join(', ')} do not belong to hotel ${hotelId}. Cross-hotel mappings are strictly prohibited.`,
          requestId: req.requestId
        });
      }
    }

    // 2. Cross-hotel rate plan isolation verification
    const ratePlanIds = [...new Set(mappings.map(m => m.ratePlanId || m.rate_plan_id).filter(Boolean))];
    if (ratePlanIds.length > 0) {
      const { data: validPlans, error: planErr } = await supabaseServiceRole
        .from('rate_plans')
        .select('id')
        .eq('hotel_id', hotelId)
        .in('id', ratePlanIds);

      if (planErr) throw planErr;
      const validPlanSet = new Set((validPlans || []).map(p => p.id));
      const invalidPlans = ratePlanIds.filter(id => !validPlanSet.has(id));
      if (invalidPlans.length > 0) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CROSS_HOTEL_ENTITY',
          message: `Rate plan ID(s) ${invalidPlans.join(', ')} do not belong to hotel ${hotelId}. Cross-hotel mappings are strictly prohibited.`,
          requestId: req.requestId
        });
      }
    }

    const now = new Date().toISOString();

    // Fetch existing mappings for this hotel & channel to match primary key IDs
    const { data: existingList } = await supabaseServiceRole
      .from('channel_rate_mappings')
      .select('*')
      .eq('hotel_id', hotelId)
      .or(`channel_connection_id.eq.${channelId},channel_connection_id.is.null`);

    const records = mappings.map(m => {
      const roomCatId = m.roomCategoryId || m.room_category_id || null;
      const ratePlanId = m.ratePlanId || m.rate_plan_id || null;

      let existing = null;
      if (m.id) {
        existing = existingList?.find(e => e.id === m.id);
      } else if (roomCatId && ratePlanId) {
        existing = existingList?.find(e => e.room_category_id === roomCatId && e.rate_plan_id === ratePlanId);
      } else if (roomCatId && (m.externalRatePlanCode || m.external_rate_plan_code)) {
        const rPlanCode = m.externalRatePlanCode || m.external_rate_plan_code;
        existing = existingList?.find(e => e.room_category_id === roomCatId && e.external_rate_plan_code === rPlanCode);
      } else if (roomCatId && (m.externalRoomCode || m.external_room_code)) {
        const rCode = m.externalRoomCode || m.external_room_code;
        existing = existingList?.find(e => e.room_category_id === roomCatId && e.external_room_code === rCode && !e.external_rate_plan_code);
      } else if (ratePlanId) {
        existing = existingList?.find(e => e.rate_plan_id === ratePlanId);
      }

      return {
        ...(existing?.id ? { id: existing.id } : (m.id ? { id: m.id } : {})),
        hotel_id: hotelId,
        channel_connection_id: channelId,
        room_category_id: roomCatId || existing?.room_category_id || null,
        rate_plan_id: ratePlanId || existing?.rate_plan_id || null,
        external_room_code: m.externalRoomCode || m.external_room_code || existing?.external_room_code || null,
        external_room_name: m.externalRoomName || m.external_room_name || existing?.external_room_name || null,
        external_rate_plan_code: m.externalRatePlanCode || m.external_rate_plan_code || existing?.external_rate_plan_code || null,
        external_rate_plan_name: m.externalRatePlanName || m.external_rate_plan_name || existing?.external_rate_plan_name || null,
        provider: 'aiosell',
        status: m.status || (
          ((m.externalRoomCode || m.external_room_code || existing?.external_room_code) ||
           (m.externalRatePlanCode || m.external_rate_plan_code || existing?.external_rate_plan_code))
            ? 'mapped'
            : 'unmapped'
        ),
        is_active: m.isActive !== undefined ? m.isActive : (m.is_active !== undefined ? m.is_active : (existing?.is_active !== undefined ? existing.is_active : true)),
        updated_at: now
      };
    });

    const { data, error } = await supabaseServiceRole
      .from('channel_rate_mappings')
      .upsert(records)
      .select();

    if (error) throw error;

    // Update connection mapping status
    const allMapped = records.every(r => r.status === 'mapped');
    const anyMapped = records.some(r => r.status === 'mapped');
    const newMappingStatus = allMapped ? 'mapped' : anyMapped ? 'partially_mapped' : 'unmapped';

    await supabaseServiceRole
      .from('channel_connections')
      .update({ mapping_status: newMappingStatus, updated_at: now })
      .eq('id', channelId)
      .eq('hotel_id', hotelId);

    await recordChannelAudit({
      req,
      hotelId,
      action: 'UPDATE_MAPPINGS',
      recordId: channelId,
      oldValue: null,
      newValue: { count: records.length, mappingStatus: newMappingStatus },
      severity: 'info',
      metadata: { channelId, count: records.length }
    });

    const normalizedMappings = (data || []).map(normalizeMapping);

    // Automatically reconcile any pending unassigned OTA reservations with the new mappings
    setImmediate(() => {
      processPendingRoomAllocations(hotelId).catch(reconcileErr => {
        console.warn('[ChannelMappings] Automatic reconciliation warning:', reconcileErr.message);
      });
    });

    res.json({ success: true, count: normalizedMappings.length, mappings: normalizedMappings, requestId: req.requestId });
  } catch (err) {
    console.error('Error saving channel mappings:', err);
    res.status(err.status || 500).json({ success: false, code: err.code || 'MAPPINGS_SAVE_FAILED', message: 'Failed to save channel mappings.', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/:channelId/sync/inventory
 * Push inventory for this channel.
 */
router.post('/:channelId/sync/inventory', checkAuth, async (req, res) => {
  const hotelId = (req.hotelId || req.auth?.hotelId);
  const { channelId } = req.params;
  const { startDate, endDate, roomCategoryIds, skipVerification } = req.body;

  try {
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const sDate = startDate || new Date().toISOString().split('T')[0];
    const eDate = endDate || sDate;

    const result = await syncInventory({
      hotelId,
      channelId,
      startDate: sDate,
      endDate: eDate,
      roomCategoryIds: roomCategoryIds || null,
      skipVerification: Boolean(skipVerification),
      triggeredBy: 'channel_sync_inventory_route'
    });

    res.json({
      success: true,
      verified: result.verified,
      message: result.message,
      recordsAttempted: result.recordsAttempted,
      recordsVerified: result.recordsVerified,
      discrepancies: result.discrepancies,
      durationMs: result.durationMs,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Inventory sync error:', err);
    res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'INVENTORY_SYNC_FAILED',
        message: err.message || 'Inventory sync failed',
        stage: err.stage || 'aiosell',
        channelId
      },
      code: err.code || 'INVENTORY_SYNC_FAILED',
      message: err.message || 'Inventory sync failed',
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/:channelId/sync/rates
 * Push rates for this channel.
 */
router.post('/:channelId/sync/rates', checkAuth, async (req, res) => {
  const hotelId = (req.hotelId || req.auth?.hotelId);
  const { channelId } = req.params;
  const { startDate, endDate, roomCategoryIds, ratePlanIds, skipVerification } = req.body;

  try {
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const sDate = startDate || new Date().toISOString().split('T')[0];
    const eDate = endDate || sDate;

    const result = await syncRates({
      hotelId,
      channelId,
      startDate: sDate,
      endDate: eDate,
      roomCategoryIds: roomCategoryIds || null,
      ratePlanIds: ratePlanIds || null,
      skipVerification: Boolean(skipVerification),
      triggeredBy: 'channel_sync_rates_route'
    });

    res.json({
      success: true,
      verified: result.verified,
      message: result.message,
      recordsAttempted: result.recordsAttempted,
      recordsVerified: result.recordsVerified,
      discrepancies: result.discrepancies,
      durationMs: result.durationMs,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Rate sync error:', err);
    res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'RATE_SYNC_FAILED',
        message: err.message || 'Rate sync failed',
        stage: err.stage || 'aiosell',
        channelId
      },
      code: err.code || 'RATE_SYNC_FAILED',
      message: err.message || 'Rate sync failed',
      requestId: req.requestId
    });
  }
});


/**
 * POST /api/channels/:channelId/fetch/inventory
 * Fetch live inventory from provider for this channel.
 */
router.post('/:channelId/fetch/inventory', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { startDate, endDate } = req.body;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const sDate = startDate || new Date().toISOString().split('T')[0];
    const eDate = endDate || new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];
    const hotelConfig = await getChannelProviderConfig(hotelId, req.requestId, req.scopedSupabase);
    
    const result = await aiosellService.fetchInventory(sDate, eDate, hotelConfig);
    const updates = result?.updates || (Array.isArray(result) ? result : []);
    const count = updates.length;

    res.json({
      success: true,
      hotelCode: hotelConfig.hotelCode,
      count,
      message: count === 0 ? 'No inventory data returned for the selected date range.' : undefined,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'INVENTORY_FETCH_FAILED',
        message: err.message || 'Failed to fetch inventory from channel provider',
        stage: 'aiosell'
      },
      code: err.code || 'INVENTORY_FETCH_FAILED',
      message: err.message,
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/:channelId/fetch/rates
 * Fetch live rates from provider for this channel.
 */
router.post('/:channelId/fetch/rates', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { startDate, endDate } = req.body;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const sDate = startDate || new Date().toISOString().split('T')[0];
    const eDate = endDate || new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];
    const hotelConfig = await getChannelProviderConfig(hotelId, req.requestId, req.scopedSupabase);
    
    const result = await aiosellService.fetchRates(sDate, eDate, hotelConfig);
    const updates = result?.updates || (Array.isArray(result) ? result : []);
    const count = updates.length;

    res.json({
      success: true,
      hotelCode: hotelConfig.hotelCode,
      count,
      message: count === 0 ? 'No rate data returned for the selected date range.' : undefined,
      result,
      requestId: req.requestId
    });
  } catch (err) {
    res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'RATE_FETCH_FAILED',
        message: err.message || 'Failed to fetch rates from channel provider',
        stage: 'aiosell'
      },
      code: err.code || 'RATE_FETCH_FAILED',
      message: err.message,
      requestId: req.requestId
    });
  }
});

/**
 * POST /api/channels/:channelId/future-bookings
 * Pull future bookings and process idempotently into reservations pipeline.
 */
router.post('/:channelId/future-bookings', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    const { startDate, endDate } = req.body;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    // Validate date range
    const sDate = startDate || new Date().toISOString().split('T')[0];
    const eDate = endDate || new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];

    if (new Date(sDate) > new Date(eDate)) {
      return res.status(400).json({ success: false, code: 'INVALID_DATE_RANGE', message: 'Start date cannot be after end date.', requestId: req.requestId });
    }
    const diffDays = Math.round((new Date(eDate) - new Date(sDate)) / (1000 * 60 * 60 * 24));
    if (diffDays > 180) {
      return res.status(400).json({ success: false, code: 'DATE_RANGE_EXCEEDED', message: 'Future booking pull date range cannot exceed 180 days.', requestId: req.requestId });
    }

    // Resolve provider config properly using the centralized resolver
    const providerConfig = await getChannelProviderConfig(hotelId, req.requestId, req.scopedSupabase);

    // Fetch channel details to know channel_name
    const { data: connection } = await (req.scopedSupabase || supabaseServiceRole)
      .from('channel_connections')
      .select('channel_name, channel_type')
      .eq('id', channelId)
      .eq('hotel_id', hotelId)
      .maybeSingle();

    const rawReservations = await aiosellService.fetchReservations(sDate, eDate, providerConfig);
    
    let list = [];
    if (Array.isArray(rawReservations)) list = rawReservations;
    else if (rawReservations && Array.isArray(rawReservations.data)) list = rawReservations.data;
    else if (rawReservations && Array.isArray(rawReservations.reservations)) list = rawReservations.reservations;

    const stats = {
      imported: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      mapping_required: 0
    };
    const errors = [];

    for (const raw of list) {
      try {
        const payload = parseWebhookPayload({
          ...raw,
          action: raw.action || 'book',
          hotelCode: providerConfig.hotelCode,
          channelName: connection?.channel_name || raw.channel || 'OTA'
        });

        const resResult = await processAiosellReservation(payload, hotelId);
        
        // Scope channel_connection_id on the record in channel_ota_reservations
        if (payload.bookingId) {
          await supabaseServiceRole
            .from('channel_ota_reservations')
            .update({ channel_connection_id: channelId })
            .eq('hotel_id', hotelId)
            .eq('ota_booking_id', payload.bookingId);
        }

        if (stats[resResult.status] !== undefined) {
          stats[resResult.status]++;
        } else {
          stats.imported++;
        }
      } catch (err) {
        errors.push(err.message || 'Error processing reservation');
        stats.failed++;
      }
    }

    // Log the pull action
    await supabaseServiceRole.from('channel_sync_logs').insert({
      hotel_id: hotelId,
      channel_connection_id: channelId,
      log_type: 'RESERVATION_PULL',
      direction: 'inbound',
      status: stats.failed > 0 && stats.imported === 0 ? 'failure' : 'success',
      message: `Pulled ${list.length} bookings (${stats.imported} imported, ${stats.updated} updated, ${stats.mapping_required} mapping required)`,
      date_range: `${sDate} to ${eDate}`,
      retry_status: 'not_retried',
      retry_count: 0
    });

    res.json({
      success: true,
      totalFetched: list.length,
      stats,
      errors,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('Error fetching future bookings:', err);
    res.status(err.status || 500).json({
      success: false,
      code: err.code || 'FUTURE_BOOKINGS_FAILED',
      message: err.message || 'Failed to fetch future bookings',
      requestId: req.requestId
    });
  }
});

/**
 * GET /api/channels/:channelId/reservations
 * Fetch reservations for a channel.
 */
router.get('/:channelId/reservations', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data, error } = await supabaseServiceRole
      .from('channel_ota_reservations')
      .select('*')
      .eq('hotel_id', hotelId)
      .eq('channel_connection_id', channelId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('Error fetching channel reservations:', err);
    res.status(500).json({ success: false, code: 'RESERVATIONS_FETCH_FAILED', message: 'Failed to fetch reservations', requestId: req.requestId });
  }
});

/**
 * GET /api/channels/:channelId/logs
 * Fetch sync logs for a channel.
 */
router.get('/:channelId/logs', checkAuth, async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelId } = req.params;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const { data, error } = await supabaseServiceRole
      .from('channel_sync_logs')
      .select('*')
      .eq('hotel_id', hotelId)
      .eq('channel_connection_id', channelId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('Error fetching channel logs:', err);
    res.status(500).json({ success: false, code: 'LOGS_FETCH_FAILED', message: 'Failed to fetch logs', requestId: req.requestId });
  }
});

/**
 * POST /api/channels
 * Manually add a channel connection.
 * Super Admin ONLY.
 */
router.post('/', checkAuth, requireRoles(['super_admin']), async (req, res) => {
  try {
    const hotelId = (req.hotelId || req.auth?.hotelId);
    const { channelType, displayName, externalChannelId } = req.body;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });
    if (!channelType || !displayName) return res.status(400).json({ success: false, code: 'MISSING_FIELDS', message: 'channelType and displayName required', requestId: req.requestId });

    // Validate that integration is setup
    await getChannelProviderConfig(hotelId, req.requestId, req.scopedSupabase);

    // Check for duplicate channel
    const { data: existingChannel } = await (req.scopedSupabase || supabaseServiceRole)
      .from('channel_connections')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('channel_type', channelType)
      .maybeSingle();

    if (existingChannel) {
      return res.status(409).json({
        success: false,
        code: 'CHANNEL_ALREADY_EXISTS',
        channelId: existingChannel.id,
        message: 'This channel is already added for this hotel.',
        requestId: req.requestId
      });
    }

    // Insert into channel_connections
    const { data, error } = await supabaseServiceRole
      .from('channel_connections')
      .insert({
        hotel_id: hotelId,
        channel_type: channelType,
        channel_name: displayName,
        external_channel_id: externalChannelId || null,
        status: 'awaiting_external_activation',
        connection_status: 'pending',
        mapping_status: 'unmapped',
        is_enabled: true
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        const { data: dup } = await supabaseServiceRole
          .from('channel_connections')
          .select('id')
          .eq('hotel_id', hotelId)
          .eq('channel_type', channelType)
          .maybeSingle();

        return res.status(409).json({
          success: false,
          code: 'CHANNEL_ALREADY_EXISTS',
          channelId: dup?.id,
          message: 'This channel is already added for this hotel.',
          requestId: req.requestId
        });
      }
      throw error;
    }

    await recordChannelAudit({
      req,
      hotelId,
      action: 'CREATE_CHANNEL',
      recordId: data.id,
      oldValue: null,
      newValue: { channelType, displayName, externalChannelId },
      severity: 'info',
      metadata: { channelType }
    });

    res.status(201).json({
      success: true,
      channel: normalizeChannel(data),
      requestId: req.requestId
    });
  } catch (err) {
    console.error(`Error adding channel:`, err);
    res.status(err.status || 500).json({
      success: false,
      code: err.code || 'CHANNEL_ADD_FAILED',
      message: err.message || 'Failed to add channel',
      requestId: req.requestId
    });
  }
});

/**
 * ALL /api/channels/sync/cron-worker
 * Scheduled / on-demand processor for pending channel sync jobs.
 * Protected by requireCronAuth and cronRateLimiter.
 */
router.all('/sync/cron-worker', cronRateLimiter, requireCronAuth, async (req, res) => {
  try {
    const { data: hotelsWithPending, error } = await supabaseServiceRole
      .from('channel_sync_jobs')
      .select('hotel_id')
      .in('status', ['pending', 'retrying'])
      .lte('next_attempt_at', new Date().toISOString())
      .limit(20);

    if (error) {
      // Table may not exist yet if migration pending
      if (error.code === '42P01' || error.code === 'PGRST205' || error.message?.includes('schema cache')) {
        return res.json({ success: true, hotelsProcessed: 0, message: 'channel_sync_jobs table not yet applied in database.' });
      }
      throw error;
    }

    const uniqueHotels = [...new Set((hotelsWithPending || []).map(h => h.hotel_id))];
    const results = [];

    for (const hId of uniqueHotels) {
      const summary = await processPendingSyncJobs(hId, { maxJobsToProcess: 5 });
      results.push(summary);
    }

    res.json({
      success: true,
      hotelsProcessed: uniqueHotels.length,
      results,
      requestId: req.requestId
    });
  } catch (err) {
    console.error('[cron-worker] Error:', err);
    res.status(500).json({
      success: false,
      code: 'CRON_WORKER_ERROR',
      message: err.message,
      requestId: req.requestId
    });
  }
});

/**
 * GET /api/channels/sync/queue-status
 * Observability endpoint for queue depth, pending jobs, and retry counts.
 */
router.get('/sync/queue-status', checkAuth, async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const queueStatus = await getQueueStatus(hotelId);
    const redisHealth = await redisService.checkRedisHealth();
    const redisMetrics = redisService.getRedisMetrics();

    res.json({
      success: true,
      hotelId,
      queue: queueStatus,
      redis: {
        health: redisHealth,
        metrics: redisMetrics
      },
      requestId: req.requestId
    });
  } catch (err) {
    res.status(500).json({ success: false, code: 'QUEUE_STATUS_ERROR', message: 'Failed to retrieve channel queue status.', requestId: req.requestId });
  }
});

/**
 * POST /api/channels/sync/trigger-worker
 * On-demand queue flush for authorized hotel admins.
 */
router.post('/sync/trigger-worker', checkAuth, async (req, res) => {
  try {
    const hotelId = req.hotelId || req.auth?.hotelId;
    if (!hotelId) return res.status(400).json({ success: false, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.', requestId: req.requestId });

    const result = await processPendingSyncJobs(hotelId, { maxJobsToProcess: 10 });
    res.json({ success: true, result, requestId: req.requestId });
  } catch (err) {
    res.status(500).json({ success: false, code: 'TRIGGER_WORKER_ERROR', message: 'Failed to trigger channel sync worker.', requestId: req.requestId });
  }
});

export default router;
