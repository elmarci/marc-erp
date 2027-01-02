// Foto de la boleta → la lee el servidor y se abre la misma revisión que usa
// el XML. Las fotos se achican aquí para que suban rápido con datos móviles.
import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Camera, ImagePlus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Btn, Modal } from '@/components/erp';
import { api, getErrorMessage } from '@/services/api';
import type { InvoiceXml } from './invoiceXml';

const MAX_PHOTOS = 4;
const MAX_SIDE = 2000;
interface Photo { id: number; blob: Blob; url: string }

async function shrink(file: Blob): Promise<Blob> {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * k); canvas.height = Math.round(bmp.height * k);
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return new Promise((ok, bad) => canvas.toBlob((b) => b ? ok(b) : bad(new Error('No se pudo preparar la foto.')), 'image/jpeg', 0.88));
}

let nextId = 1;

export function InvoicePhotoModal({ onClose, onRead }: { onClose: () => void; onRead: (invoice: InvoiceXml) => void }) {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const hasTouch = window.matchMedia('(pointer: coarse)').matches;

  const add = async (files: Blob[]) => {
    for (const f of files) {
      try {
        const blob = await shrink(f);
        const url = URL.createObjectURL(blob);
        setPhotos((v) => {
          if (v.length >= MAX_PHOTOS) { toast.error(`Máximo ${MAX_PHOTOS} fotos por boleta.`); return v; }
          return [...v, { id: nextId++, blob, url }];
        });
      } catch { toast.error('Esa foto no se pudo abrir. Prueba con una foto JPG o PNG.'); }
    }
  };
  const addRef = useRef(add);
  addRef.current = add;

  // En la PC se puede pegar la foto copiada de WhatsApp Web.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); void addRef.current(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const read = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      photos.forEach((p, i) => form.append('photos', p.blob, `boleta-${i + 1}.jpg`));
      return (await api.post<{ data: InvoiceXml }>('/purchases/invoice-photo', form, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 200_000,
      })).data.data;
    },
    onSuccess: (invoice) => onRead({ ...invoice, photos: photos.map((p) => p.url) }),
  });

  const input = (ref: React.RefObject<HTMLInputElement>, label: string, camera: boolean) => (
    <input ref={ref} type="file" accept="image/*" className="hidden" aria-label={label}
      {...(camera ? { capture: 'environment' as const } : { multiple: true })}
      onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ''; read.reset(); void add(fs); }} />
  );

  return (
    <Modal open onOpenChange={(v) => { if (!v && !read.isPending) onClose(); }} size="md" keepOpen
      title="Foto de la boleta" description="Una boleta a la vez. Si es larga, tómala en partes."
      footer={<>
        <Btn disabled={read.isPending} onClick={onClose}>Cancelar</Btn>
        <Btn variant="primary" disabled={photos.length === 0} loading={read.isPending} onClick={() => read.mutate()}>Leer boleta</Btn>
      </>}
    >
      <div className="flex flex-col gap-4">
        {photos.length > 0 && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {photos.map((p, i) => (
              <div key={p.id} className="relative overflow-hidden rounded-srf bg-surface-2">
                <img src={p.url} alt={`Foto ${i + 1} de la boleta`} className="aspect-[3/4] w-full object-cover" />
                {!read.isPending && (
                  <button type="button" aria-label={`Quitar foto ${i + 1}`}
                    onClick={() => { URL.revokeObjectURL(p.url); read.reset(); setPhotos((v) => v.filter((x) => x.id !== p.id)); }}
                    className="absolute right-1.5 top-1.5 grid size-9 place-items-center rounded-full bg-surface text-ink shadow">
                    <X className="size-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {read.isPending ? (
          <p role="status" className="py-2 text-center text-table text-ink">Leyendo la boleta. Puede tardar hasta un minuto.</p>
        ) : photos.length < MAX_PHOTOS && (
          <div className="flex flex-col gap-2 sm:flex-row">
            {hasTouch && <Btn className="h-11 flex-1" onClick={() => cameraRef.current?.click()}><Camera />{photos.length ? 'Tomar otra parte' : 'Tomar foto'}</Btn>}
            <Btn className="h-11 flex-1" onClick={() => galleryRef.current?.click()}><ImagePlus />{hasTouch ? 'Elegir de la galería' : 'Elegir fotos'}</Btn>
          </div>
        )}
        {read.isError && <p role="alert" className="text-table text-bad-ink">{getErrorMessage(read.error)}</p>}
        {!read.isPending && (
          <p className="text-meta text-ink-muted">
            Estira el papel, evita sombras y que se vean el RUC, el número y el total.
            {!hasTouch && ' También puedes copiar la foto en WhatsApp Web y pegarla aquí con Ctrl + V.'}
          </p>
        )}
        {input(cameraRef, 'Tomar foto de la boleta', true)}
        {input(galleryRef, 'Elegir fotos de la boleta', false)}
      </div>
    </Modal>
  );
}
