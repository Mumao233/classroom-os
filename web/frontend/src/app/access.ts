/** UI selection only. The private server independently enforces mTLS, identity and route restrictions. */
export const OWNER_ONLY = import.meta.env.MODE === 'owner';
