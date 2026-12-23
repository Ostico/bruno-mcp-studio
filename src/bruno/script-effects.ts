/** Where a script sends the run. */
export interface ScriptFlow {
  /** The request to run next, by name; `null` ends the group. */
  nextRequest?: string | null;
  /** The group ends after this request. */
  stop?: true;
  /** This request is not sent. Only a pre-request script can ask for it. */
  skip?: true;
}

/** What a script did besides runtime variables and changes to the request. */
export interface ScriptEffects {
  /** Environment variables written, for the rest of the group; `null` removes one. */
  environment?: Record<string, unknown>;
  /** The same for collection variables. */
  collection?: Record<string, unknown>;
  flow?: ScriptFlow;
}
