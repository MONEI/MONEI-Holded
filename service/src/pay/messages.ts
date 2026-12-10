import type { PageLanguage } from "../language.ts";

export type PayPageKind =
  | "pay"
  | "nothingPending"
  | "contactMerchant"
  | "inProgress"
  | "invalid"
  | "thanks"
  | "unavailable";

type PageText = { title: string; message: string };

export type PayMessages = {
  /** The MONEI payment description and the pay page title. */
  describeInvoice: (documentNumber: string) => string;
  payButton: string;
  pages: Record<Exclude<PayPageKind, "pay">, PageText>;
};

export const payMessages: Record<PageLanguage, PayMessages> = {
  es: {
    describeInvoice: (number) => `Factura ${number}`,
    payButton: "Pagar",
    pages: {
      nothingPending: { title: "Nada pendiente", message: "Esta factura no tiene importe pendiente de pago." },
      contactMerchant: {
        title: "Contacta con el comercio",
        message: "Esta factura no se puede pagar en línea. Contacta con quien te la envió.",
      },
      inProgress: {
        title: "Pago en curso",
        message: "Hay un pago de esta factura en curso. Vuelve a intentarlo en unos minutos.",
      },
      invalid: {
        title: "Enlace no válido",
        message: "Este enlace de pago no es válido. Contacta con quien te lo envió.",
      },
      thanks: { title: "Gracias", message: "Hemos recibido tu pago." },
      unavailable: {
        title: "No disponible",
        message: "El pago no está disponible ahora. Vuelve a intentarlo más tarde.",
      },
    },
  },
  ca: {
    describeInvoice: (number) => `Factura ${number}`,
    payButton: "Pagar",
    pages: {
      nothingPending: { title: "Res pendent", message: "Aquesta factura no té cap import pendent de pagament." },
      contactMerchant: {
        title: "Contacta amb el comerç",
        message: "Aquesta factura no es pot pagar en línia. Contacta amb qui te l'ha enviada.",
      },
      inProgress: {
        title: "Pagament en curs",
        message: "Hi ha un pagament d'aquesta factura en curs. Torna-ho a provar d'aquí a uns minuts.",
      },
      invalid: {
        title: "Enllaç no vàlid",
        message: "Aquest enllaç de pagament no és vàlid. Contacta amb qui te l'ha enviat.",
      },
      thanks: { title: "Gràcies", message: "Hem rebut el teu pagament." },
      unavailable: {
        title: "No disponible",
        message: "El pagament no està disponible ara. Torna-ho a provar més tard.",
      },
    },
  },
  en: {
    describeInvoice: (number) => `Invoice ${number}`,
    payButton: "Pay",
    pages: {
      nothingPending: { title: "Nothing to pay", message: "This invoice has no amount left to pay." },
      contactMerchant: {
        title: "Contact the business",
        message: "This invoice cannot be paid online. Contact the business that sent it.",
      },
      inProgress: {
        title: "Payment in progress",
        message: "A payment of this invoice is in progress. Try again in a few minutes.",
      },
      invalid: {
        title: "Invalid link",
        message: "This payment link is not valid. Contact the business that sent it.",
      },
      thanks: { title: "Thank you", message: "We have received your payment." },
      unavailable: { title: "Not available", message: "Payment is not available right now. Try again later." },
    },
  },
  fr: {
    describeInvoice: (number) => `Facture ${number}`,
    payButton: "Payer",
    pages: {
      nothingPending: { title: "Rien à payer", message: "Cette facture n'a aucun montant restant à payer." },
      contactMerchant: {
        title: "Contactez l'entreprise",
        message: "Cette facture ne peut pas être payée en ligne. Contactez l'entreprise qui vous l'a envoyée.",
      },
      inProgress: {
        title: "Paiement en cours",
        message: "Un paiement de cette facture est en cours. Réessayez dans quelques minutes.",
      },
      invalid: {
        title: "Lien non valide",
        message: "Ce lien de paiement n'est pas valide. Contactez l'entreprise qui vous l'a envoyé.",
      },
      thanks: { title: "Merci", message: "Nous avons bien reçu votre paiement." },
      unavailable: {
        title: "Indisponible",
        message: "Le paiement n'est pas disponible pour le moment. Réessayez plus tard.",
      },
    },
  },
  pt: {
    describeInvoice: (number) => `Fatura ${number}`,
    payButton: "Pagar",
    pages: {
      nothingPending: { title: "Nada pendente", message: "Esta fatura não tem nenhum valor pendente." },
      contactMerchant: {
        title: "Contacte a empresa",
        message: "Esta fatura não pode ser paga online. Contacte a empresa que a enviou.",
      },
      inProgress: {
        title: "Pagamento em curso",
        message: "Há um pagamento desta fatura em curso. Tente novamente dentro de alguns minutos.",
      },
      invalid: {
        title: "Link inválido",
        message: "Este link de pagamento não é válido. Contacte a empresa que o enviou.",
      },
      thanks: { title: "Obrigado", message: "Recebemos o seu pagamento." },
      unavailable: {
        title: "Indisponível",
        message: "O pagamento não está disponível de momento. Tente novamente mais tarde.",
      },
    },
  },
};
