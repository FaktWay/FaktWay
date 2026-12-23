import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { XMLParser } from 'fast-xml-parser';

const siec = vi.hoisted(() => ({ odpowiedzi: [] as string[] }));
vi.mock('node:https', () => {
  const request = (_opts: unknown, onResponse: (res: unknown) => void) => {
    const req = new EventEmitter();
    return Object.assign(req, {
      write: () => true,
      destroy: () => req,
      end: () => {
        const body = siec.odpowiedzi.shift();
        if (body === undefined) throw new Error('Test: nieoczekiwane zapytanie do GUS');
        const res = Object.assign(new EventEmitter(), { statusCode: 200, resume: () => {} });
        onResponse(res);
        res.emit('data', Buffer.from(body, 'utf8'));
        res.emit('end');
      },
    });
  };
  return { request, default: { request } };
});

import { lookupCompanyByNip } from '@/lib/gus/client';
import { decodeSoapXml } from '@/lib/gus/xml-entities';

describe('GUS SOAP XML entity decoding', () => {
  it('decodes each supported entity once, including adjacent entities', () => {
    expect(decodeSoapXml('&lt;&gt;&quot;&apos;&amp;')).toBe('<>"\'&');
    expect(decodeSoapXml('&amp;lt; &amp;gt; &amp;quot; &amp;apos; &amp;amp;'))
      .toBe('&lt; &gt; &quot; &apos; &amp;');
  });

  it('leaves unknown entities and ordinary company text unchanged', () => {
    expect(decodeSoapXml('Firma Zażółć &unknown; &#60;')).toBe('Firma Zażółć &unknown; &#60;');
  });

  it.each([
    {
      encodedName: 'Firma A &amp;amp; B',
      expected: 'Firma A & B',
    },
    {
      encodedName: 'Firma &amp;lt;Laboratorium&amp;gt;',
      expected: 'Firma <Laboratorium>',
    },
    {
      encodedName: 'Firma literalne &amp;amp;lt; i &amp;amp;gt;',
      expected: 'Firma literalne &lt; i &gt;',
    },
    {
      encodedName: 'Firma &amp;quot;Test&amp;quot; &amp;apos;Oddział&amp;apos;',
      expected: 'Firma "Test" \'Oddział\'',
    },
  ])('preserves company text through SOAP decoding and the inner XML parser: $expected', ({ encodedName, expected }) => {
    const soapResult = '&lt;root&gt;&lt;dane&gt;&lt;Nazwa&gt;' + encodedName + '&lt;/Nazwa&gt;&lt;/dane&gt;&lt;/root&gt;';
    const parsed = new XMLParser({ parseTagValue: false }).parse(decodeSoapXml(soapResult)) as {
      root: { dane: { Nazwa: string } };
    };
    expect(parsed).toEqual({ root: { dane: { Nazwa: expected } } });
  });

  it('keeps encoded markup inside a company name as text, not injected record fields', () => {
    const soapResult = '&lt;root&gt;&lt;dane&gt;&lt;Nazwa&gt;Firma &amp;lt;/Nazwa&amp;gt;&amp;lt;Nip&amp;gt;1234567890&amp;lt;/Nip&amp;gt;&lt;/Nazwa&gt;&lt;/dane&gt;&lt;/root&gt;';
    const parsed = new XMLParser({ parseTagValue: false }).parse(decodeSoapXml(soapResult)) as {
      root: { dane: { Nazwa: string; Nip?: string } };
    };
    expect(parsed.root.dane.Nazwa).toBe('Firma </Nazwa><Nip>1234567890</Nip>');
    expect(parsed.root.dane.Nip).toBeUndefined();
  });
});

/** Z-064: prawdziwa ścieżka `lookupCompanyByNip`, zastąpiona jest tylko sieć. */
describe('dane firmy z GUS z odwołaniami do znaków', () => {
  beforeEach(() => vi.stubEnv('E2E_MOCK_GUS', ''));
  afterEach(() => vi.unstubAllEnvs());

  /** Rekord GUS jest XML-em zapisanym jako tekst w kopercie SOAP, więc każdy „&” jest zakodowany drugi raz. */
  const firma = async (nazwa: string, ulica = 'ul. Łąkowa') => {
    const rekord = `<root><dane><Nip>1234567890</Nip><Nazwa>${nazwa}</Nazwa><Ulica>${ulica}</Ulica><NrLokalu></NrLokalu></dane></root>`
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    siec.odpowiedzi = [
      '<s:Envelope><s:Body><ZalogujResult>sesja</ZalogujResult></s:Body></s:Envelope>',
      `<s:Envelope><s:Body><DaneSzukajPodmiotyResult>${rekord}</DaneSzukajPodmiotyResult></s:Body></s:Envelope>`,
    ];
    const wynik = await lookupCompanyByNip('1234567890');
    if (wynik.kind !== 'found') throw new Error(`Test: GUS zwrócił ${wynik.kind}`);
    return wynik.data;
  };

  it.each([
    ['dziesiętnie', '&#321;', '&#261;'],
    ['szesnastkowo', '&#x141;', '&#x105;'],
  ])('nazwa i ulica zapisane %s dają ten sam wynik co zwykły zapis', async (_zapis, l, a) => {
    const zwykly = await firma('Łódź &amp; Syn');
    expect(zwykly).toMatchObject({ name: 'Łódź & Syn', street: 'ul. Łąkowa' });
    expect(await firma(`${l}ódź &amp; Syn&#13;`, `ul. ${l}${a}kowa`)).toEqual(zwykly);
  });

  it('odwołanie jest rozkodowane raz: „&amp;#x141;” zostaje tekstem', async () => {
    expect((await firma('&amp;#x141;ódź')).name).toBe('&#x141;ódź');
  });
});
