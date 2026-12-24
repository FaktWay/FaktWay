'use client';

import { useState, useTransition, type ReactElement } from 'react';
import { toast } from 'sonner';

import {
  deleteContractorPriceAction,
  listContractorOptionsAction,
  listContractorPricesAction,
  saveContractorPriceAction,
} from '@/app/actions/produkty';
import { useFirmaKarty } from '@/components/dashboard/firma-karty';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatPlMoney } from '@/lib/format/pl';
import { contractorPriceSchema, type ContractorPriceItem } from '@/lib/produkty/ceny-kontrahenta-model';
import type { ProductListItem } from '@/lib/produkty/model';

type Option = { id: string; name: string; nip: string };

/**
 * Ceny produktu dla konkretnych kontrahentów (plan kompletnej aplikacji, krok 2.6).
 * Pokazywane tylko przy włączonym wyłączniku `contractorPricesEnabled` (odczyt na stronie).
 * Cena z cennika kontrahenta zastępuje cenę z katalogu w podpowiedzi formularza faktury,
 * gdy nabywcą jest ten kontrahent; wystawionych faktur nie zmienia.
 */
export function ContractorPricesDialog({ product, trigger }: { product: ProductListItem; trigger: ReactElement }) {
  const firma = useFirmaKarty()
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ContractorPriceItem[] | null>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [contractorId, setContractorId] = useState('');
  const [net, setNet] = useState('');
  const [gross, setGross] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  async function load() {
    setLoadFailed(false);
    const [prices, contractors] = await Promise.all([listContractorPricesAction(product.id), listContractorOptionsAction()]);
    if (!prices.ok || !contractors.ok) {
      setLoadFailed(true);
      return;
    }
    setItems(prices.items);
    setOptions(contractors.items);
  }

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (!next) return;
    setItems(null);
    setError(null);
    void load();
  }

  function save() {
    if (!contractorId) {
      setError('Wybierz kontrahenta.');
      return;
    }
    const parsed = contractorPriceSchema.safeParse({ priceNet: net, priceGross: gross });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Sprawdź cenę.');
      return;
    }
    setError(null);
    start(async () => {
      const r = await saveContractorPriceAction(product.id, contractorId, { priceNet: net, priceGross: gross }, firma);
      if (!r.success) {
        setError(r.error);
        return;
      }
      toast.success('Zapisano cenę dla kontrahenta.');
      setNet('');
      setGross('');
      await load();
    });
  }

  function remove(id: string) {
    start(async () => {
      const r = await deleteContractorPriceAction(product.id, id, firma);
      if (!r.success) {
        toast.error(r.error);
        return;
      }
      toast.success('Usunięto cenę. Produkt wraca do ceny z katalogu.');
      await load();
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger render={trigger} />
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>Ceny dla kontrahentów: {product.name}</DialogTitle>
          <DialogDescription>
            Gdy w fakturze wybierzesz nabywcę z tej listy, podpowiedź produktu weźmie jego cenę zamiast ceny z katalogu.
            Możesz ją zmienić w pozycji. Wystawionych faktur ta zmiana nie rusza.
          </DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <p role='alert' className='text-destructive text-sm'>
            Nie udało się wczytać cen. Zamknij okno i otwórz je ponownie za chwilę.
          </p>
        ) : items === null ? (
          <p className='text-muted-foreground text-sm'>Wczytywanie…</p>
        ) : (
          <>
            {items.length === 0 ? (
              <p className='text-muted-foreground text-sm'>Żaden kontrahent nie ma jeszcze własnej ceny tego produktu.</p>
            ) : (
              <ul className='divide-y text-sm'>
                {items.map((i) => (
                  <li key={i.contractorId} className='flex items-center justify-between gap-2 py-2'>
                    <span className='min-w-0'>
                      <span className='block truncate font-medium'>{i.contractorName}</span>
                      <span className='text-muted-foreground block text-xs'>
                        NIP {i.contractorNip} · netto {i.priceNet === null ? 'brak' : formatPlMoney(i.priceNet)} · brutto{' '}
                        {i.priceGross === null ? 'brak' : formatPlMoney(i.priceGross)}
                      </span>
                    </span>
                    <Button variant='ghost' size='sm' className='text-destructive' disabled={pending} onClick={() => remove(i.contractorId)}>
                      Usuń
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            <div className='grid gap-3 border-t pt-3'>
              <div className='grid gap-1.5'>
                <Label htmlFor='cp-contractor'>Kontrahent</Label>
                <select
                  id='cp-contractor'
                  className='border-input bg-background h-9 rounded-md border px-2 text-sm'
                  value={contractorId}
                  onChange={(e) => setContractorId(e.target.value)}
                >
                  <option value=''>Wybierz kontrahenta</option>
                  {options.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.nip})
                    </option>
                  ))}
                </select>
              </div>
              <div className='grid grid-cols-2 gap-3'>
                <div className='grid gap-1.5'>
                  <Label htmlFor='cp-net'>Cena netto (zł)</Label>
                  <Input id='cp-net' inputMode='decimal' placeholder='np. 1100,00' value={net} onChange={(e) => setNet(e.target.value)} />
                </div>
                <div className='grid gap-1.5'>
                  <Label htmlFor='cp-gross'>Cena brutto (zł)</Label>
                  <Input id='cp-gross' inputMode='decimal' placeholder='opcjonalnie' value={gross} onChange={(e) => setGross(e.target.value)} />
                </div>
              </div>
              <p className='text-muted-foreground text-xs'>
                Podaj cenę netto, brutto albo obie. Faktura w danej metodzie weźmie tylko tę cenę, jednej nie wyliczamy z drugiej.
              </p>
              {error ? (
                <p role='alert' className='text-destructive text-sm'>
                  {error}
                </p>
              ) : null}
              <Button onClick={save} disabled={pending}>
                Zapisz cenę
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
