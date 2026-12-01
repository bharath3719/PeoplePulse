import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { UpdateEmployeeBankInput } from '@peoplepulse/core';
import { api, ApiError } from '@/lib/api';

/**
 * Sensitive fields are OPTIONAL in this type — and that is not laziness.
 *
 * The server REMOVES fields the caller may not see (it does not null them), so
 * `panMasked` is genuinely absent for a user without `employee.identifiers.view`.
 * Typing them as optional forces every consumer to handle the absence, which is
 * exactly the outcome we want: a component cannot accidentally render `undefined`
 * where a salary should be.
 */
export interface Employee {
  id: string;
  empCode: string;
  firstName: string;
  lastName: string | null;
  workEmail: string | null;
  phone: string | null;
  joinDate: string;
  status: string;
  employmentType: string;
  locationId: string | null;
  departmentId: string | null;
  designationId: string | null;
  gradeId: string | null;
  managerId: string | null;
  pfStatus: string;
  hasPriorPfMembership: boolean;
  esiStatus: string;

  dateOfBirth?: string | null;
  gender?: string | null;
  personalEmail?: string | null;
  panMasked?: string | null;
  uan?: string | null;
  esicNumber?: string | null;
  bankAccountMasked?: string | null;
  bankIfsc?: string | null;
  bankName?: string | null;
  pfJoiningWageRupees?: number | null;
}

/** Where someone sits, by name. Only the single profile carries it; the list has ids. */
export interface Placement {
  department: string | null;
  designation: string | null;
  location: string | null;
  grade: string | null;
  manager: { id: string; name: string } | null;
}

export interface EmployeeProfile extends Employee {
  placement: Placement;
}

/** One line of a profile's timeline: an audit entry about them or their leave. */
export interface ActivityEntry {
  id: string;
  at: string;
  entity: string;
  action: string;
  actorEmail: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** `enabled: false` for someone without `employee.view`, whom the API would refuse. */
export function useEmployees(search?: string, enabled = true) {
  return useQuery({
    queryKey: ['employees', search ?? ''],
    queryFn: () =>
      api.get<{ data: Employee[] }>(`/employees${search ? `?search=${encodeURIComponent(search)}` : ''}`),
    select: (r) => r.data,
    enabled,
  });
}

/**
 * `enabled: false` once the employee is deleted, so the page showing that does
 * not refetch a 404. A 404 is not retried: deleted, another company's, or never
 * there, asking again will not change the answer.
 */
export function useEmployee(id: string, enabled = true) {
  return useQuery({
    queryKey: ['employee', id],
    queryFn: () => api.get<EmployeeProfile>(`/employees/${id}`),
    enabled,
    retry: (failures, error) => !(error instanceof ApiError && error.status === 404) && failures < 3,
  });
}

export function useCreateEmployee() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: unknown) => api.post<Employee>('/employees', input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['employees'] }),
  });
}

/**
 * Correct an employee. The body is a PATCH: absent = unchanged, null = cleared.
 *
 * The response is the server's view of the corrected record — including a PF
 * status it may have re-derived — so it replaces the cached profile outright.
 * Its placement is refetched: a new department or manager is a new name, which
 * only GET /employees/:id gives.
 */
export function useUpdateEmployee(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.patch<Employee>(`/employees/${id}`, patch),
    onSuccess: (employee) => {
      keepPlacement(qc, id, employee);
      refreshProfile(qc, id);
      void qc.invalidateQueries({ queryKey: ['employees'] });
    },
  });
}

/**
 * Change where salary is paid. Its own endpoint, gated on `employee.bank.edit`
 * — which needs an MFA-verified session.
 */
export function useUpdateEmployeeBank(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateEmployeeBankInput) => api.patch<Employee>(`/employees/${id}/bank`, input),
    onSuccess: (employee) => {
      keepPlacement(qc, id, employee);
      void qc.invalidateQueries({ queryKey: ['employee', id, 'activity'] });
      void qc.invalidateQueries({ queryKey: ['employees'] });
    },
  });
}

/**
 * Delete an employee. The server picks the tier (D-19): never paid, the record
 * is gone; paid, it is anonymised and kept for statutory retention.
 *
 * The profile is dropped from the cache rather than refetched — it would 404.
 */
export function useDeleteEmployee(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete<{ deleted: 'HARD' | 'ANONYMISED' }>(`/employees/${id}`),
    onSuccess: () => {
      qc.removeQueries({ queryKey: ['employee', id] });
      void qc.invalidateQueries({ queryKey: ['employees'] });
    },
  });
}

/** A write returns the record without its placement; keep the cached one so the header does not blink. */
function keepPlacement(qc: QueryClient, id: string, employee: Employee) {
  qc.setQueryData<EmployeeProfile>(['employee', id], (old) =>
    old ? { ...employee, placement: old.placement } : undefined);
}

/**
 * The profile and its timeline, by exact key. Never the whole ['employee', id]
 * prefix: that would refetch revealed identifiers, and each fetch of those is
 * an audited decryption (TR-52) nobody asked for.
 */
function refreshProfile(qc: QueryClient, id: string) {
  void qc.invalidateQueries({ queryKey: ['employee', id], exact: true });
  void qc.invalidateQueries({ queryKey: ['employee', id, 'activity'] });
}

/** The profile's timeline (`audit.view`), newest first. */
export function useEmployeeActivity(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['employee', id, 'activity'],
    queryFn: () => api.get<ActivityEntry[]>(`/employees/${id}/activity`),
    enabled,
  });
}

/** Decrypting PAN / bank details is a separate, audited call (TR-52). */
export function useRevealIdentifiers(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['employee', id, 'identifiers'],
    queryFn: () => api.get<{ pan: string | null; bankAccount: string | null }>(`/employees/${id}/identifiers`),
    enabled,
    staleTime: 0,
    gcTime: 0, // never cache decrypted PII in memory longer than needed
  });
}
