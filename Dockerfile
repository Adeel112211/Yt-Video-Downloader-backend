FROM node:18-bullseye-slim

# Install Python (for yt-dlp) and FFmpeg
RUN apt-get update && \
    apt-get install -y python3 curl ffmpeg && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files and install dependencies
COPY package*.json ./
RUN npm install --production

# Copy source files
COPY . .

# Expose the port the app runs on
EXPOSE 5000

# Start the application
CMD ["npm", "start"]
