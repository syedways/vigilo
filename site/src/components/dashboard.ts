import overviewLight from "../../public/demo/overview-light.webp";
import overviewDark from "../../public/demo/overview-dark.webp";
import overviewPhoneLight from "../../public/demo/overview-phone-light.webp";
import overviewPhoneDark from "../../public/demo/overview-phone-dark.webp";
import checkLight from "../../public/demo/check-light.webp";
import checkDark from "../../public/demo/check-dark.webp";
import phoneLight from "../../public/demo/phone-light.webp";
import phoneDark from "../../public/demo/phone-dark.webp";
import incidentLight from "../../public/demo/incident-light.webp";
import incidentDark from "../../public/demo/incident-dark.webp";
import incidentPhoneLight from "../../public/demo/incident-phone-light.webp";
import incidentPhoneDark from "../../public/demo/incident-phone-dark.webp";

export const overview = {
  light: { desktop: overviewLight, phone: overviewPhoneLight },
  dark: { desktop: overviewDark, phone: overviewPhoneDark },
};

export const screenshots = [
  {
    title: "Overview",
    alt: "Overview shows failed checks and open incidents. One agent is online, one is offline, and one has never checked in.",
    images: overview,
  },
  {
    title: "Check history",
    alt: "Flaky edge is up again. Its history shows clusters of failures between successful probes.",
    images: {
      light: { desktop: checkLight, phone: phoneLight },
      dark: { desktop: checkDark, phone: phoneDark },
    },
  },
  {
    title: "Incident details",
    alt: "The Flaky edge incident opened after three failures and recovered after two successes.",
    images: {
      light: { desktop: incidentLight, phone: incidentPhoneLight },
      dark: { desktop: incidentDark, phone: incidentPhoneDark },
    },
  },
];
