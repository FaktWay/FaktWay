import { ProfileMenu } from '@/components/dashboard/profile-menu';
import { firmyPozaBiurem, pokazPanelBiura } from '@/lib/biuro/dostep';
import type { RamkaBiura } from '@/lib/biuro/nawigacja';
import { pokazMoichKlientow } from '@/lib/dashboard/moi-klienci';
import { getDashboardOrgSwitcherProps } from '@/lib/dashboard-shell-data';

/**
 * Menu profilu w pasku górnym z danymi firm (nazwa aktywnej, lista do
 * przełączania). Te same dane i to samo zachowanie co dawny przełącznik
 * firmy w pasku: bez aktywnej organizacji `getDashboardOrgSwitcherProps`
 * przekierowuje do onboardingu. Z tych samych członkostw (bez nowego
 * zapytania) liczy, czy pokazać „Moi klienci” (krok 6.2). „Panel biura”
 * (Z-019) pyta bazę o biura zalogowanego tylko przy włączonej fladze.
 * Pracownik biura bez żadnej firmy (`biuro.firma === null`) ma menu bez firm.
 * W panelu menu wymienia tylko firmy, które nie są klientami biura (Z-070);
 * o klientów pyta bazę tylko dla pracownika biura.
 */
export default async function DashboardProfileMenu({
  email,
  name,
  biuro = null,
}: {
  email: string;
  name?: string;
  biuro?: RamkaBiura | null;
}) {
  const bezFirmy = biuro?.firma === null;
  const [{ memberships, activeName }, biuroLink] = await Promise.all([
    bezFirmy ? { memberships: [], activeName: null } : getDashboardOrgSwitcherProps(),
    pokazPanelBiura(),
  ]);
  const wlasneFirmy = biuro ? await firmyPozaBiurem(memberships) : [];
  return (
    <ProfileMenu
      email={email}
      name={name}
      company={activeName}
      memberships={memberships}
      wlasneFirmy={wlasneFirmy}
      clientsLink={pokazMoichKlientow(memberships)}
      biuroLink={biuroLink}
      biuro={biuro}
    />
  );
}
