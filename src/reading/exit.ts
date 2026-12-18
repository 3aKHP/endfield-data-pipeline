/** Process exit codes of the reading commands. They are an interface for the workflow, not an implementation detail. */
export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
/** The upstream inputs changed inside one resource version; a person must confirm a higher revision. */
export const EXIT_DRIFT = 2;
/** A new resource version brought new text inputs. */
export const EXIT_UPDATE = 10;
