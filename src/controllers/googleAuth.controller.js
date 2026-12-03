import { OAuth2Client } from "google-auth-library";
import { randomBytes } from "node:crypto";
import User from "../models/user.model.js";
import { getRedis } from "../lib/redis.js";
import { createSessionStore } from "../lib/sessionStore.js";
import { signAccessToken } from "../utils/sessionTokens.js";
import { setAuthCookies } from "../utils/authCookies.js";

// Public OAuth client ID for the Lotta storefront. Deployments can override it.
const storefrontGoogleClientId = "349852643881-8pq53hipggv73fnndg9eot6el4ko6p5m.apps.googleusercontent.com";

function publicGoogleClientId() {
  const id = process.env.GOOGLE_CLIENT_ID?.trim() || storefrontGoogleClientId;
  return /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(id) ? id : null;
}

// Google Identity Services needs the public OAuth client ID, never a client secret.
export function googleConfig(_req, res) {
  res.set("Cache-Control", "no-store");
  return res.json({clientId: publicGoogleClientId()});
}

export async function googleLogin(req,res) {
  const clientId = publicGoogleClientId();
  if (!clientId) return res.status(503).json({message:"Google sign-in unavailable"});
  const credential = req.body?.credential;
  if (typeof credential !== "string" || credential.length > 12000) return res.status(400).json({message:"Invalid Google credential"});
  let p;
  try {
    const ticket = await new OAuth2Client(clientId).verifyIdToken({idToken:credential,audience:clientId});
    p = ticket.getPayload();
  } catch { return res.status(401).json({message:"Invalid Google credential"}); }
  if (!p?.sub || !p.email || p.email_verified !== true) return res.status(401).json({message:"Verified Google email required"});
  const email = p.email.trim().toLowerCase();
  let user = await User.findOne({googleSub:p.sub});
  if (!user) {
    if (await User.exists({email})) return res.status(409).json({message:"Sign in to your existing account first"});
    try {
      user = await User.create({googleSub:p.sub,email,username:"google-"+randomBytes(12).toString("hex"),displayName:String(p.name || "").slice(0,80),password:randomBytes(32).toString("hex"),role:"customer"});
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({message:"Account already exists; retry sign-in"});
      throw error;
    }
  }
  if (user.disabled || user.role !== "customer") return res.status(403).json({message:"Google sign-in restricted to customer accounts"});
  const session = await createSessionStore(getRedis()).create(user.id);
  setAuthCookies(res,signAccessToken(user.id,session.sessionId),session.refreshToken);
  return res.json({user:{id:user.id,username:user.username,displayName:user.displayName,email:user.email,phone:user.phone,role:user.role,profileImage:user.profileImage},profileIncomplete:!user.phone});
}

export async function linkGoogle(req,res) {
  if (req.user.role !== "customer") return res.sendStatus(403);
  const {credential,password} = req.body || {};
  const clientId = publicGoogleClientId();
  if (!clientId) return res.sendStatus(503);
  if (typeof credential !== "string" || credential.length > 12000 || typeof password !== "string" || Buffer.byteLength(password)>72) return res.sendStatus(400);
  const user = await User.findById(req.user.id).select("+googleSub");
  if (!user || user.disabled || !(await user.comparePassword(password))) return res.sendStatus(401);
  let p;
  try { p = (await new OAuth2Client(clientId).verifyIdToken({idToken:credential,audience:clientId})).getPayload(); }
  catch { return res.sendStatus(401); }
  if (!p?.sub || p.email_verified !== true || p.email?.trim().toLowerCase() !== user.email.trim().toLowerCase()) return res.sendStatus(403);
  if (user.googleSub === p.sub) return res.sendStatus(204);
  if (user.googleSub) return res.sendStatus(409);
  try {
    const result = await User.updateOne({_id:user.id,googleSub:{$exists:false}},{$set:{googleSub:p.sub}});
    return res.sendStatus(result.modifiedCount === 1 ? 204 : 409);
  } catch(error) { if(error.code===11000) return res.sendStatus(409); throw error; }
}

