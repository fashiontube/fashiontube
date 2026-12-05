/**
 * The site's contact address: shown on /about, /privacy and /terms (and anywhere else that offers a contact).
 * hello@fashiontube.org is a forwarding address (Cloudflare Email Routing, receive only; set up and tested 2026-11-19).
 * Empty = no mailbox: every page then leaves its contact lines out and still reads as a whole.
 */
export const CONTACT_EMAIL = 'hello@fashiontube.org'

/**
 * Who runs the site, as Privacy and Terms name it ("FashionTube is operated by …"; LICENSE and README name the same),
 * and the one place that name is kept. Empty = the pages leave the line out.
 */
export const OPERATOR_NAME: string = 'THiNK UNIVERSE'

/** The public repository (the channel list, the standard and the code); '' = no link is shown. */
export const REPO_URL: string = 'https://github.com/fashiontube/fashiontube' // '' = no link (it was off while the repository was private, 11-25 to 12-05)
