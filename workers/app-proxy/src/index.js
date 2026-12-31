import { createHostRedirect } from "../../shared/host-redirect.js";

// Until the website for managing packages is here, the sign-in page is the
// only part of it that exists.
export default createHostRedirect({ label: "app.zpkg.net", location: "https://auth.zpkg.net/" });
