import {connect,migrate,verify,safeError} from '../src/database.mjs';
const command=process.argv[2]??'verify';
if(!['migrate','verify'].includes(command))throw new Error('Use migrate or verify');
let client;
try{client=await connect();const result=await(command==='migrate'?migrate(client):verify(client));console.log(JSON.stringify({status:result.status??'verified',version:result.version,tables:result.counts},null,2));}
catch(error){console.error(JSON.stringify(safeError(error)));process.exitCode=1;}
finally{await client?.end();}
