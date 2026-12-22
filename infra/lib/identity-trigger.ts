/**
 * Pre Token Generation (V1_0) for the user pool: no token is issued to the CLI
 * app client unless the verified email is the Owner's, so no other Google
 * account ever holds a CLI-client token. The web client is untouched.
 *
 * The CLI client id is only known after the pool exists, and the pool needs
 * this function, so the id cannot be an environment variable (a cycle). It
 * is read at run time from an SSM parameter whose name is fixed, and cached.
 * If the read fails the trigger throws and every login fails closed.
 */
export const PRE_TOKEN_GENERATION_SOURCE = `
const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
const ssm = new SSMClient({});
let cliClientId;

async function loadCliClientId() {
  if (!cliClientId) {
    const result = await ssm.send(new GetParameterCommand({ Name: process.env.CLI_CLIENT_PARAMETER }));
    cliClientId = result.Parameter.Value;
  }
  return cliClientId;
}

exports.handler = async (event) => {
  if (event.callerContext.clientId !== (await loadCliClientId())) return event;
  const attributes = event.request.userAttributes;
  const verified = attributes.email_verified === true || attributes.email_verified === "true";
  const email = String(attributes.email ?? "");
  // Printable ASCII only, checked before lowercasing: characters such as the
  // Kelvin sign lowercase to ASCII letters and would pass for the Owner.
  if (verified && /^[\\x21-\\x7e]+$/.test(email) && email.toLowerCase() === process.env.OWNER_EMAIL) {
    return event;
  }
  throw new Error("not allowed");
};
`;
