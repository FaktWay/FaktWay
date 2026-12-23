import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';

import { render } from '@react-email/render';
import { describe, expect, it } from 'vitest';

import InvoiceFailed from '@/lib/email/templates/InvoiceFailed';
import { operatorInvoiceButtons } from '@/lib/admin/ksef-operator-policy';
import { failedInvoiceButtons, KSEF_SEND_MESSAGES } from '@/lib/invoices/ksef-send-policy';
import {
  compareDuplicate,
  FAKTFLOW_SYSTEM_INFO,
  hexHashToBase64,
  knownNumberVerdictMessage,
  numberTakenLogMessage,
  numberTakenMessage,
  operatorVerdictLogMessage,
  summarizeInvoiceXml,
} from '@/lib/ksef/duplicate-verdict';
import { duplicateDecisionOptions } from '@/lib/ksef/duplicate-decision';
import { classifySendError, KsefSendVerdictError, sendVerdictIn } from '@/lib/ksef/send-error-codes';

import { decisionFacts, validCheck } from './helpers/ksef-duplicate-decision-cases';

/**
 * D-A4-1: werdykt przy cudzym 440 — czysty moduł. Kierunek bezpieczny prawnie:
 * „numer zajęty” tylko dla oryginału spoza FaktWay; zgodność z wcześniejszą
 * próbą liczy się tylko przy tej samej treści co teraz.
 */

const xml = (o: { systemInfo?: string; date?: string; gross?: string; ns?: string } = {}) => {
  const p = o.ns ? `${o.ns}:` : '';
  return `<?xml version="1.0" encoding="UTF-8"?><${p}Faktura><${p}Naglowek><${p}DataWytworzeniaFa>${o.date ?? '2026-10-01T10:00:00Z'}</${p}DataWytworzeniaFa>` +
    `${o.systemInfo === undefined ? `<${p}SystemInfo>${FAKTFLOW_SYSTEM_INFO}</${p}SystemInfo>` : o.systemInfo ? `<${p}SystemInfo>${o.systemInfo}</${p}SystemInfo>` : ''}</${p}Naglowek>` +
    `<${p}Podmiot2><${p}DaneIdentyfikacyjne><${p}NIP>5252241585</${p}NIP><${p}Nazwa>Klient</${p}Nazwa></${p}DaneIdentyfikacyjne></${p}Podmiot2>` +
    `<${p}Fa><${p}KodWaluty>PLN</${p}KodWaluty><${p}P_1>2026-10-01</${p}P_1><${p}P_2>FV 2026/10/001</${p}P_2><${p}P_15>${o.gross ?? '123.00'}</${p}P_15></${p}Fa></${p}Faktura>`;
};
const b64 = (s: string) => createHash('sha256').update(s).digest('base64');

describe('compareDuplicate', () => {
  it('bieżący plik bajt w bajt → identical', () => {
    const ours = xml();
    expect(compareDuplicate({ originalBytes: Buffer.from(ours), currentHashBase64: b64(ours), earlierHashesBase64: [], ourXml: ours }))
      .toMatchObject({ verdict: 'identical', matchedHash: b64(ours) });
  });

  it('wcześniejsza próba z tą samą treścią (inna data wytworzenia) → identical', () => {
    const earlier = xml({ date: '2026-09-01T08:00:00Z' });
    const current = xml();
    expect(compareDuplicate({ originalBytes: Buffer.from(earlier), currentHashBase64: b64(current), earlierHashesBase64: [b64(earlier)], ourXml: current }))
      .toMatchObject({ verdict: 'identical', matchedHash: b64(earlier) });
  });

  it('wcześniejsza próba o innej treści (po powrocie do szkicu) → operator, nie identical', () => {
    const earlier = xml({ gross: '150.00' });
    const current = xml();
    expect(compareDuplicate({ originalBytes: Buffer.from(earlier), currentHashBase64: b64(current), earlierHashesBase64: [b64(earlier)], ourXml: current }))
      .toMatchObject({ verdict: 'operator', reason: 'faktflow-original' });
  });

  it('wcześniejsza próba zgodna skrótem, ale bez bieżącego pliku do porównania → operator', () => {
    const earlier = xml({ date: '2026-09-01T08:00:00Z' });
    expect(compareDuplicate({ originalBytes: Buffer.from(earlier), currentHashBase64: 'inny', earlierHashesBase64: [b64(earlier)], ourXml: null }).verdict)
      .toBe('operator');
  });

  it('oryginał z FaktWay, inna data wytworzenia, bez skrótu w historii → operator z informacją „treść zgodna”', () => {
    const cmp = compareDuplicate({ originalBytes: Buffer.from(xml({ date: '2026-08-01T00:00:00Z' })), currentHashBase64: b64(xml()), earlierHashesBase64: [], ourXml: xml() });
    expect(cmp).toMatchObject({ verdict: 'operator', reason: 'faktflow-original', sameContentExceptHeader: true });
  });

  it('inny program, ale ta sama treść co nasza (tylko nagłówek inny) → operator (ta sama sprzedaż), nie „numer zajęty”', () => {
    const cmp = compareDuplicate({ originalBytes: Buffer.from(xml({ systemInfo: 'Inny Program 2.0', date: '2026-08-01T00:00:00Z' })), currentHashBase64: b64(xml()), earlierHashesBase64: [], ourXml: xml() });
    expect(cmp).toMatchObject({ verdict: 'operator', reason: 'same-content-other-program' });
  });

  it.each([
    ['inny SystemInfo', xml({ systemInfo: 'Inny Program 2.0', gross: '999.99' })],
    ['bez SystemInfo', xml({ systemInfo: '', gross: '999.99' })],
    ['prefiks przestrzeni nazw', xml({ systemInfo: 'Inny', ns: 'tns', gross: '999.99' })],
  ])('oryginał spoza FaktWay o innej treści (%s) → foreign', (_l, original) => {
    expect(compareDuplicate({ originalBytes: Buffer.from(original), currentHashBase64: b64(xml()), earlierHashesBase64: [], ourXml: xml() }).verdict)
      .toBe('foreign');
  });
});

describe('dane oryginału i komunikat „numer zajęty”', () => {
  it('summarizeInvoiceXml czyta P_1, P_2, P_15, walutę i nabywcę (także z prefiksem)', () => {
    expect(summarizeInvoiceXml(xml({ systemInfo: 'Inny', ns: 'tns', gross: '999.99' }))).toEqual({
      systemInfo: 'Inny', number: 'FV 2026/10/001', issueDate: '2026-10-01',
      buyerNip: '5252241585', buyerName: 'Klient', gross: '999.99', currency: 'PLN',
    });
  });

  it('komunikat podaje numer KSeF, dane oryginału i obie drogi (ta sama sprzedaż / inna)', () => {
    const msg = numberTakenMessage('FV 2026/10/001', 'K-OBCA', summarizeInvoiceXml(xml({ systemInfo: 'Inny Program', gross: '999.99' })));
    expect(msg).toContain('K-OBCA');
    expect(msg).toContain('999.99 PLN');
    expect(msg).toContain('Klient, NIP 5252241585');
    expect(msg).toContain('„Inny Program”');
    expect(msg).toContain('nie wystawiaj jej ponownie');
    // D-A4-1b-3 PR B (decyzja 3, 07.10.2026): szkic po „numer zajęty” jest wycofany —
    // zwykłej faktury nie da się usunąć (00148), więc tekst nie każe „usuń go”.
    expect(msg).toContain('wystaw ją jako nową fakturę z nowym numerem');
  });

  it('U21a (decyzja 3): „numer zajęty” — dokumentu nie wyślesz, inna sprzedaż jako nowa faktura; bez „usuń go”', () => {
    const msg = numberTakenMessage('FV 2026/10/001', 'K-OBCA', summarizeInvoiceXml(xml({ systemInfo: 'Inny Program', gross: '999.99' })));
    expect(msg).toContain('Tego dokumentu nie wyślesz do KSeF');
    expect(msg).toContain('wystaw ją jako nową fakturę z nowym numerem');
    expect(msg).not.toMatch(/usuń go/i);
    expect(msg).toBe(
      'W KSeF jest już faktura Twojej firmy o numerze FV 2026/10/001 (numer KSeF K-OBCA, z 2026-10-01, dla Klient, NIP 5252241585, na 999.99 PLN), ' +
      'wystawiona w programie „Inny Program”. Tego dokumentu nie wyślesz do KSeF. ' +
      'Jeśli to ta sama sprzedaż — nie wystawiaj jej ponownie (zmiany: korekta tamtej faktury). ' +
      'Jeśli to inna sprzedaż — wystaw ją jako nową fakturę z nowym numerem.',
    );
    const unknownProgram = numberTakenMessage('FV 2026/10/001', 'K-OBCA', summarizeInvoiceXml(xml({ systemInfo: '', gross: '999.99' })));
    expect(unknownProgram).toContain(', wystawiona poza FaktWay. Tego dokumentu nie wyślesz do KSeF.');
    expect(unknownProgram).not.toMatch(/usuń go/i);
  });

  it('U21b (C16): known-number — dokument Y w tekście; „na karcie faktury” tylko, gdy oryginał nie może być nasz; bez operatora', () => {
    const known = { id: 'inna', internalNumber: 'FV/INNA/1' };
    const forClient = knownNumberVerdictMessage('K-ZNANA', known, false);
    expect(forClient).toBe(
      'KSeF ma już fakturę o tym numerze (numer KSeF K-ZNANA), a w FaktWay ten numer KSeF ma dokument FV/INNA/1 — ' +
      'do rozstrzygnięcia na karcie faktury (ta sama czy inna sprzedaż); nie wystawiaj jej ponownie.',
    );
    expect(forClient).toContain('FV/INNA/1');
    expect(forClient).toContain('do rozstrzygnięcia na karcie faktury');
    const own = knownNumberVerdictMessage('K-ZNANA', known, true);
    expect(own).toBe(
      'KSeF ma już fakturę o tym numerze (numer KSeF K-ZNANA), a w FaktWay ten numer KSeF ma dokument FV/INNA/1; ' +
      'faktura w KSeF może być wcześniejszą wysyłką tego dokumentu z FaktWay — wyjaśnia to pomoc FaktWay; nie wystawiaj jej ponownie.',
    );
    expect(own).toContain('wcześniejszą wysyłką');
    expect(own).not.toContain('na karcie faktury');
    for (const text of [forClient, own]) expect(text).not.toMatch(/operator/i);
    expect(knownNumberVerdictMessage('K-ZNANA', { id: 'inna', internalNumber: null }, false)).toContain('ma dokument bez numeru');
  });

  it('F-093-440: teksty operatora — rodzaj werdyktu i numer KSeF, bez danych oryginału', () => {
    const original = xml({ systemInfo: 'Inny Program', gross: '999.99' });
    const summary = summarizeInvoiceXml(original);
    const base = { matchedHash: null, summary };
    const cases = [
      numberTakenLogMessage('K-OBCA'),
      operatorVerdictLogMessage('K-OBCA', { ...base, verdict: 'operator', reason: 'same-content-other-program', sameContentExceptHeader: true }),
      operatorVerdictLogMessage('K-OBCA', { ...base, verdict: 'operator', reason: 'faktflow-original', sameContentExceptHeader: true }),
      operatorVerdictLogMessage('K-OBCA', { ...base, verdict: 'operator', reason: 'faktflow-original', sameContentExceptHeader: false }),
    ];
    expect(cases).toEqual([
      'KSeF ma już fakturę o tym numerze (numer KSeF K-OBCA) spoza FaktWay, o innej treści: numer zajęty.',
      'KSeF ma już fakturę o tym numerze (numer KSeF K-OBCA) spoza FaktWay, z tą samą treścią: ta sama sprzedaż, do uzgodnienia przez operatora.',
      'KSeF ma już fakturę o tym numerze (numer KSeF K-OBCA) z oznaczeniem FaktWay, z inną datą wytworzenia (treść zgodna): do uzgodnienia przez operatora.',
      'KSeF ma już fakturę o tym numerze (numer KSeF K-OBCA) z oznaczeniem FaktWay, o innej treści: do uzgodnienia przez operatora.',
    ]);
    for (const text of cases) {
      for (const value of ['Klient', '5252241585', '2026-10-01', '999.99', 'Inny Program']) expect(text).not.toContain(value);
    }
  });

  it('F-093-440: nośnik werdyktu — tekst klienta w polu prywatnym (bez JSON, inspect), kod i tekst operatora jak dotąd', () => {
    const carrier = new KsefSendVerdictError('KSEF_NUMBER_TAKEN', 'tekst operatora', 'Klient, NIP 5252241585');
    const wrapped = new Error('[KSEF_NUMBER_TAKEN] tekst operatora', { cause: new Error('pośredni', { cause: carrier }) });

    expect(carrier.message).toBe('tekst operatora');
    expect(carrier.customerMessage).toBe('Klient, NIP 5252241585');
    expect(`${inspect(wrapped, { depth: 8 })}${JSON.stringify(wrapped)}${JSON.stringify(carrier)}`).not.toMatch(/Klient|5252241585/);
    expect(sendVerdictIn(wrapped)).toBe(carrier);
    expect(sendVerdictIn(new Error('bez werdyktu'))).toBeNull();
    expect(classifySendError(wrapped).code).toBe('KSEF_NUMBER_TAKEN');
    // Werdykt bez osobnego tekstu klienta: oba teksty te same.
    expect(new KsefSendVerdictError('KSEF_DUPLICATE_RECONCILE', 'wspólny').customerMessage).toBe('wspólny');
  });

  it('hexHashToBase64: tylko 64 znaki hex', () => {
    expect(hexHashToBase64('a'.repeat(64))).toBe(Buffer.from('a'.repeat(64), 'hex').toString('base64'));
    expect(hexHashToBase64('abc')).toBeNull();
    expect(hexHashToBase64(null)).toBeNull();
  });
});

describe('strażnik: każdy generator FaktWay podpisuje plik tym samym SystemInfo', () => {
  it.each([
    'lib/xml/fa3-generator.ts',
    'lib/ksef/fa3-correction-generator.ts',
    'lib/ksef/fa3-advance-generator.ts',
  ])('%s', (file) => {
    const source = readFileSync(path.join(process.cwd(), file), 'utf8');
    expect(source).toContain(`DEFAULT_SYSTEM_INFO = '${FAKTFLOW_SYSTEM_INFO}'`);
  });
});

describe('KSEF_NUMBER_TAKEN — wyjście dla klienta i operatora', () => {
  it('klient: „Wróć do szkicu” (bez „Wyślij ponownie”) i zdanie z obiema drogami', () => {
    expect(failedInvoiceButtons({
      status: 'failed', errorCode: 'KSEF_NUMBER_TAKEN', invoiceKind: 'regular', canManage: true,
      facts: { sendData: 'stored', kindHeld: false, issueDatePassed: false }, environmentKnown: true,
    }))
      .toEqual({ resend: false, reset: true, settings: false, info: KSEF_SEND_MESSAGES.numberTaken });
  });

  it('operator: szkic dostępny (wpisy number_taken nie są dowodem), ponowienie nie', () => {
    const b = operatorInvoiceButtons({
      direction: 'outgoing', status: 'failed', errorCode: 'KSEF_NUMBER_TAKEN', invoiceKind: 'regular', openSent: false, evidence: false,
      facts: { sendData: 'stored', kindHeld: false, issueDatePassed: false }, environmentKnown: true,
    });
    expect(b.requeue.enabled).toBe(false);
    expect(b.reset.enabled).toBe(true);
  });
});

/** Z-064: KSeF oddaje plik oryginału tak, jak zapisał go inny program, także z odwołaniami do znaków. */
describe('odwołania do znaków w pliku oryginału', () => {
  const zapisy = [
    ['dziesiętnie', '&#321;', '&#47;'],
    ['szesnastkowo', '&#x141;', '&#x2F;'],
  ] as const;
  const plik = (nazwa: string, numer: string, systemInfo = 'Inny Program') => xml({ systemInfo })
    .replace('<Nazwa>Klient</Nazwa>', `<Nazwa>${nazwa}</Nazwa>`)
    .replace('<P_2>FV 2026/10/001</P_2>', `<P_2>${numer}</P_2>`);
  const zwykly = plik('Łódź &amp; Syn', 'FV/Ł/1');

  it.each(zapisy)('numer i nabywca zapisane %s dają ten sam opis co zwykły zapis', (_zapis, l, ukosnik) => {
    const opis = summarizeInvoiceXml(plik(`${l}ódź &#38; Syn&#13;`, `FV${ukosnik}${l}${ukosnik}1`));
    expect(opis).toEqual(summarizeInvoiceXml(zwykly));
    expect(opis).toMatchObject({ number: 'FV/Ł/1', buyerName: 'Łódź & Syn' });
  });

  it('„&amp;” jest rozkodowane raz', () => {
    expect(summarizeInvoiceXml(plik('A &amp; B', 'A&amp;B/1'))).toMatchObject({ buyerName: 'A & B', number: 'A&B/1' });
    expect(summarizeInvoiceXml(plik('A &amp;amp; B &amp;#x141;', '1')).buyerName).toBe('A &amp; B &#x141;');
  });

  it.each(zapisy)('ten sam nabywca zapisany %s nie daje różnicy w tabeli porównania dla klienta', (_zapis, l) => {
    const summary = { ...(validCheck().summary as object), buyerName: summarizeInvoiceXml(plik(`${l}ódź &amp; Syn`, '1')).buyerName };
    const facts = decisionFacts({ check: validCheck({ summary }), invoice: { buyer_data: { name: 'Łódź & Syn' } } });
    const view = duplicateDecisionOptions({ facts, actor: 'client', canManage: true, environment: 'test', now: new Date('2026-10-07T10:00:00.000Z') });
    if (view.kind !== 'decidable') throw new Error(`Test: widok ${view.kind}`);
    expect(view.comparison.find((r) => r.label === 'Nabywca')).toMatchObject({ ksef: 'Łódź & Syn', ours: 'Łódź & Syn', same: true });
  });

  it.each(zapisy)('ta sama treść z innego programu, nabywca zapisany %s → ta sama sprzedaż, nie „numer zajęty”', (_zapis, l) => {
    const porownaj = (oryginal: string) => compareDuplicate({
      originalBytes: Buffer.from(oryginal), currentHashBase64: b64(zwykly), earlierHashesBase64: [], ourXml: plik('Łódź &amp; Syn', 'FV/Ł/1', FAKTFLOW_SYSTEM_INFO),
    });
    expect(porownaj(plik(`${l}ódź &#38; Syn&#13;`, 'FV/Ł/1'))).toMatchObject({ verdict: 'operator', reason: 'same-content-other-program' });
    // Sama spacja na brzegu pola to ta sama treść (jak `xsd:token`), spacja w środku nie.
    expect(porownaj(plik('Łódź &amp; Syn ', 'FV/Ł/1')).verdict).toBe('operator');
    expect(porownaj(plik('Łódź &amp;  Syn', 'FV/Ł/1')).verdict).toBe('foreign');
    // Inny tekst zostaje innym tekstem: „&amp;#x141;” to nie „Ł”, a „&amp;lt;” to nie „&lt;”.
    expect(porownaj(plik('&amp;#x141;ódź &amp; Syn', 'FV/Ł/1')).verdict).toBe('foreign');
    expect(compareDuplicate({
      originalBytes: Buffer.from(plik('A &amp;lt; B', '1')), currentHashBase64: null, earlierHashesBase64: [], ourXml: plik('A &lt; B', '1'),
    }).verdict).toBe('foreign');
  });

  it('znacznik HTML w numerze, nabywcy i nazwie programu zostaje w e-mailu tekstem', async () => {
    const atak = '&lt;img src=x onerror=alert(1)&gt;';
    const opis = summarizeInvoiceXml(plik(`Klient ${atak}`, `FV&#60;b&#62;1${atak}`, `Program ${atak}`));
    expect(opis.number).toBe('FV<b>1<img src=x onerror=alert(1)>');
    const html = await render(InvoiceFailed({
      invoiceId: 'f-1', appUrl: 'https://example.test', errorMessage: numberTakenMessage(opis.number!, 'K-OBCA', opis),
    }));
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).not.toContain('FV<b>1');
    expect(html).toContain('FV&lt;b&gt;1&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('dla Klient &lt;img src=x onerror=alert(1)&gt;');
  });
});
