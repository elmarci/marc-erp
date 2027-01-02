// Crear un producto sin salir de la compra: solo lo indispensable para poder
// venderlo. El costo y el stock los pone la misma compra al registrarse.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Btn, Field, Modal, fieldCls } from '@/components/erp';
import { MoneyInput } from '@/components/ui/money-input';
import { api, getErrorMessage } from '@/services/api';
import { cn } from '@/lib/utils';
import type { Product } from './types';

interface CategoryOption { id: string; name: string; children?: Array<{ id: string; name: string }> }

export function QuickProductModal({ initialName = '', initialBarcode = '', onClose, onCreated }: {
  initialName?: string; initialBarcode?: string; onClose: () => void; onCreated: (p: Product) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(initialName);
  const [barcode, setBarcode] = useState(initialBarcode);
  const [categoryId, setCategoryId] = useState('');
  const [salePrice, setSalePrice] = useState('');
  const [bulkUnit, setBulkUnit] = useState('');

  const { data: categories } = useQuery({
    queryKey: ['categories'],
    queryFn: async () => (await api.get<{ data: CategoryOption[] }>('/products/categories')).data.data,
  });

  const mutation = useMutation({
    mutationFn: () => api.post<{ data: Product }>('/products', {
      name: name.trim(), barcode: barcode.trim() || null, categoryId, unitOfMeasure: 'UNIT',
      costPrice: 0, salePrice: Number(salePrice),
      isBulk: !!bulkUnit, bulkUnit: bulkUnit || null,
    }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['products-search'] });
      toast.success('Producto creado y agregado a la compra.');
      onCreated(res.data.data);
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });
  const ready = name.trim().length > 1 && !!categoryId && Number(salePrice) > 0;

  return (
    <Modal open onOpenChange={(v) => { if (!v) onClose(); }} size="sm" keepOpen
      title="Producto nuevo" description="El costo y el stock se toman de esta compra."
      footer={<>
        <Btn onClick={onClose}>Cancelar</Btn>
        <Btn variant="primary" disabled={!ready} loading={mutation.isPending} onClick={() => mutation.mutate()}>Crear y agregar</Btn>
      </>}
    >
      <div className="flex flex-col gap-3">
        <Field label="Nombre" required>
          <input className={fieldCls} value={name} autoFocus={!initialName} maxLength={200}
            placeholder="Ej: Galleta Soda Field 34 g" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Código de barras">
          <input className={cn(fieldCls, 'font-mono')} value={barcode} placeholder="Opcional" onChange={(e) => setBarcode(e.target.value)} />
        </Field>
        <Field label="Categoría" required>
          <select className={fieldCls} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Elegir categoría</option>
            {categories?.map((c) => c.children?.length
              ? <optgroup key={c.id} label={c.name}>
                <option value={c.id}>{c.name} (general)</option>
                {c.children.map((ch) => <option key={ch.id} value={ch.id}>{ch.name}</option>)}
              </optgroup>
              : <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Precio de venta" required>
            <MoneyInput size="sm" min={0} value={salePrice} onChange={(e) => setSalePrice(e.target.value)} />
          </Field>
          <Field label="Se vende por">
            <select className={fieldCls} value={bulkUnit} onChange={(e) => setBulkUnit(e.target.value)}>
              <option value="">Unidad</option>
              <option value="kg">Kilo (a granel)</option>
              <option value="L">Litro (a granel)</option>
            </select>
          </Field>
        </div>
      </div>
    </Modal>
  );
}
