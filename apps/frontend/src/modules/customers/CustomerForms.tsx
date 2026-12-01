// Ventana de Clientes: crear o editar un cliente (el cobro de fiados está en DebtModals.tsx).
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Btn, Check, Field, Modal, fieldCls } from '@/components/erp';
import { api, getErrorMessage } from '@/services/api';
import { cn } from '@/lib/utils';
import { TYPE_LABELS, type Customer } from './types';

/* ─── Crear o editar cliente ────────────────────────────────────────────── */
export function CustomerModal({ customer, onClose }: { customer?: Customer; onClose: () => void }) {
  const queryClient = useQueryClient();
  const isEdit = !!customer;

  const [form, setForm] = useState({
    firstName: customer?.firstName ?? '',
    lastName: customer?.lastName ?? '',
    taxId: customer?.taxId ?? '',
    taxIdType: customer?.taxIdType ?? 'DNI',
    businessName: customer?.businessName ?? '',
    email: customer?.email ?? '',
    phone: customer?.phone ?? '',
    address: customer?.address ?? '',
    type: customer?.type ?? 'REGULAR',
    creditLimit: String(customer?.creditLimit ?? 0),
    isActive: customer?.isActive ?? true,
    notes: customer?.notes ?? '',
  });

  const set = (k: keyof typeof form) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      setForm((v) => ({ ...v, [k]: e.target.value }));

  const mutation = useMutation({
    mutationFn: () => {
      const payload = {
        ...form,
        lastName: form.lastName || null,
        taxId: form.taxId || null,
        businessName: form.businessName || null,
        email: form.email || null,
        phone: form.phone || null,
        address: form.address || null,
        notes: form.notes || null,
        creditLimit: Number(form.creditLimit),
      };
      return isEdit
        ? api.put(`/customers/${customer!.id}`, payload)
        : api.post('/customers', payload);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['customers'] });
      toast.success(isEdit ? 'Cliente actualizado.' : 'Cliente creado.');
      onClose();
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={isEdit ? 'Editar cliente' : 'Nuevo cliente'}
      footer={<>
        <Btn onClick={onClose}>Cancelar</Btn>
        <Btn variant="primary" onClick={() => mutation.mutate()} loading={mutation.isPending} disabled={!form.firstName}>
          {isEdit ? 'Guardar cambios' : 'Crear cliente'}
        </Btn>
      </>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Nombre" required><input className={fieldCls} value={form.firstName} onChange={set('firstName')} placeholder="Juan" autoFocus /></Field>
        <Field label="Apellido"><input className={fieldCls} value={form.lastName} onChange={set('lastName')} placeholder="Pérez" /></Field>
        <Field label="Tipo doc.">
          <select className={fieldCls} value={form.taxIdType} onChange={set('taxIdType')}>
            <option value="DNI">DNI</option>
            <option value="RUC">RUC</option>
            <option value="CE">C.E.</option>
            <option value="PASAPORTE">Pasaporte</option>
          </select>
        </Field>
        <Field label="N° documento"><input className={cn(fieldCls, 'tabular-nums')} value={form.taxId} onChange={set('taxId')} placeholder="12345678" /></Field>
        <Field label="Razón social / empresa" className="col-span-2"><input className={fieldCls} value={form.businessName} onChange={set('businessName')} placeholder="Empresa S.A.C. (opcional)" /></Field>
        <Field label="Teléfono"><input className={cn(fieldCls, 'tabular-nums')} value={form.phone} onChange={set('phone')} placeholder="987654321" /></Field>
        <Field label="Email"><input type="email" className={fieldCls} value={form.email} onChange={set('email')} placeholder="correo@ejemplo.com" /></Field>
        <Field label="Dirección" className="col-span-2"><input className={fieldCls} value={form.address} onChange={set('address')} placeholder="Av. Los Clientes 123" /></Field>
        <Field label="Tipo de cliente">
          <select className={fieldCls} value={form.type} onChange={set('type')}>
            {Object.entries(TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
        <Field label="Límite de crédito (S/)">
          <input type="number" min={0} step={50} className={cn(fieldCls, 'text-right tabular-nums')} value={form.creditLimit} onChange={set('creditLimit')} />
        </Field>
        <Field label="Notas" className="col-span-2"><input className={fieldCls} value={form.notes} onChange={set('notes')} placeholder="Observaciones del cliente…" /></Field>
        {isEdit && (
          <label className="col-span-2 flex cursor-pointer items-center gap-2 text-table font-medium text-ink">
            <Check checked={form.isActive} onChange={() => setForm((v) => ({ ...v, isActive: !v.isActive }))} label="Cliente activo" />
            Cliente activo
          </label>
        )}
      </div>
    </Modal>
  );
}
