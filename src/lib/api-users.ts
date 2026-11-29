import { apiFetch } from './api-fetch';
import { supabase } from './supabase';
import { getCurrentHotelId } from './api';

export interface StaffUserPermissions {
  canLaundry?: boolean;
  canMaintenance?: boolean;
  canApproveInspection?: boolean;
}

export interface StaffUser {
  id: string;
  userId?: string | null;
  hotelId: string;
  email: string;
  username: string;
  role: 'Housekeeping' | 'Reception' | 'Accounts' | 'Manager' | 'Owner' | string;
  systemRole: string;
  status: 'Active' | 'Inactive' | string;
  name: string;
  mobile: string;
  shift: string;
  assignedFloor?: string;
  assignedCategoryId?: string;
  permissions: StaffUserPermissions;
  createdAt?: string;
}

export interface CreateStaffUserInput {
  name: string;
  mobile?: string;
  username: string;
  password?: string;
  role: string;
  assignedFloor?: string;
  assignedCategoryId?: string;
  shift?: string;
  status?: string;
  permissions?: StaffUserPermissions;
}

export interface UpdateStaffUserInput {
  name?: string;
  mobile?: string;
  role?: string;
  shift?: string;
  assignedFloor?: string;
  assignedCategoryId?: string;
  status?: string;
  permissions?: StaffUserPermissions;
  password?: string;
}

export const fetchStaffUsers = async (): Promise<StaffUser[]> => {
  try {
    const res = await apiFetch('/api/users');
    if (res && Array.isArray(res.users)) {
      return res.users;
    }
  } catch (err: any) {
    console.warn('[fetchStaffUsers] Backend API fetch failed, falling back to direct Supabase tenant query:', err?.message || err);
  }

  // Resilient fallback directly from Supabase with strict tenant isolation
  try {
    const hotelId = getCurrentHotelId();
    if (!hotelId) return [];

    const [{ data: admins }, { data: hkStaff }] = await Promise.all([
      supabase.from('hotel_admins').select('id, user_id, hotel_id, role, staff_role, email, is_active, created_at').eq('hotel_id', hotelId),
      supabase.from('housekeeping_staff').select('id, name, phone, role, is_active, created_at').eq('hotel_id', hotelId),
    ]);

    const hkMap = new Map();
    (hkStaff || []).forEach((h: any) => {
      if (h.phone) hkMap.set(String(h.phone).replace(/\D/g, ''), h);
      if (h.name) hkMap.set(String(h.name).toLowerCase().trim(), h);
    });

    const fallbackUsers: StaffUser[] = (admins || []).map((admin: any) => {
      const adminEmail = (admin.email || '').toLowerCase();
      const matchingHk = Array.from(hkMap.values()).find((h: any) => h?.name && adminEmail.includes(h.name.toLowerCase().trim()));
      let username = admin.email || 'Staff';
      if (admin.email && admin.email.includes('@')) {
        username = admin.email.split('@')[0];
      }
      const rawRole = admin.staff_role || (admin.role === 'hotel_admin' ? 'Owner' : 'Reception');
      const displayRole = rawRole.charAt(0).toUpperCase() + rawRole.slice(1);

      return {
        id: admin.id,
        userId: admin.user_id,
        hotelId: admin.hotel_id,
        email: admin.email || '',
        username,
        role: displayRole,
        systemRole: admin.role,
        status: admin.is_active ? 'Active' : 'Inactive',
        name: matchingHk?.name || username,
        mobile: matchingHk?.phone || '',
        shift: 'General',
        permissions: {
          canLaundry: false,
          canMaintenance: true,
          canApproveInspection: displayRole === 'Manager' || displayRole === 'Owner',
        },
        createdAt: admin.created_at,
      };
    });

    return fallbackUsers;
  } catch (err) {
    console.error('[fetchStaffUsers] Fallback failed:', err);
    return [];
  }
};

export const createStaffUser = async (input: CreateStaffUserInput): Promise<StaffUser> => {
  const res = await apiFetch('/api/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.user;
};

export const updateStaffUser = async (id: string, input: UpdateStaffUserInput): Promise<void> => {
  await apiFetch(`/api/users/${id}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
};

export const deleteStaffUser = async (id: string): Promise<void> => {
  await apiFetch(`/api/users/${id}`, {
    method: 'DELETE',
  });
};
