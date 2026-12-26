import {loadFeeds} from './ink-feeds.js'
export async function loadUsdcConversion(){
  try {
    const {rate}=await loadFeeds()
    return rate?.expires>Date.now()/1000?rate:null
  } catch {return null}
}
