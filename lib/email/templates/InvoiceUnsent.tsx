import { Body, Button, Container, Head, Heading, Hr, Html, Text } from '@react-email/components';

import { unsentTexts, type UnsentVariant } from '@/lib/ksef/unsent-invoice';

import { EmailLogo } from './EmailLogo';

export interface InvoiceUnsentProps {
  invoiceId: string;
  invoiceNumber: string;
  /** `YYYY-MM-DD` — ostatni dzień przesłania. */
  deadline: string;
  variant: UnsentVariant;
  appUrl: string;
}

export default function InvoiceUnsent({ invoiceId, invoiceNumber, deadline, variant, appUrl }: InvoiceUnsentProps) {
  const texts = unsentTexts(variant, invoiceNumber, deadline);
  return (
    <Html lang="pl">
      <Head />
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailLogo />
          <Heading style={headingStyle}>{texts.subject}</Heading>
          <Text style={textStyle}>{texts.what}</Text>
          {texts.deadlineNote && <Text style={textStyle}>{texts.deadlineNote}</Text>}
          <Text style={textStyle}>{texts.todo}</Text>
          <Button href={`${appUrl}/invoices/${invoiceId}`} style={buttonStyle}>
            Otwórz fakturę
          </Button>
          <Hr style={hrStyle} />
          <Text style={footerStyle}>Wiadomość automatyczna z systemu FaktWay.</Text>
        </Container>
      </Body>
    </Html>
  );
}

const bodyStyle = {
  backgroundColor: '#f6f6f6',
  fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
};
const containerStyle = {
  backgroundColor: '#ffffff',
  maxWidth: '600px',
  margin: '40px auto',
  padding: '40px',
  borderRadius: '8px',
};
const headingStyle = { color: '#dc2626', fontSize: '24px', margin: '0 0 24px 0' };
const textStyle = { color: '#374151', fontSize: '16px', lineHeight: '24px' };
const buttonStyle = {
  backgroundColor: '#dc2626',
  color: '#ffffff',
  padding: '12px 24px',
  borderRadius: '6px',
  textDecoration: 'none',
  display: 'inline-block',
};
const hrStyle = { borderColor: '#e5e7eb', margin: '32px 0 16px 0' };
const footerStyle = { color: '#9ca3af', fontSize: '12px' };
